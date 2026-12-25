// The default model is the newest one of its class in OpenAI's own list, unless a
// person chose one (cinatra-ai/cinatra#6978). The connector's own `register(ctx)`
// and the real `openai` client run against made-up lists and answers:
// `globalThis.fetch` is stubbed, so no request leaves the test.

import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmProviderAdapter } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
import { DECLARED_DEFAULT_OPENAI_MODEL, newestAstraModel } from "../model-rules";
import { withoutKey } from "../without-key";

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

const DAY_MS = 24 * 60 * 60 * 1000;

/** What OpenAI lists today, as far as it bears on the class. */
const LISTED = [
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-6-astra",
  "gpt-6-luna",
  "gpt-6.1-sol",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.3-astra",
];

type Row = {
  apiKey?: string;
  projectId?: string;
  defaultModel?: string;
  serviceTier?: "default" | "flex" | "priority";
  loggingEnabled?: boolean;
};

let row: Row;
/** What OpenAI lists, or its whole answer. */
let listed: string[] | "unreadable" | (() => Response);
/** The key the connection service keeps; it counts before the one of the row. */
let serviceKey: string | null;
/** A list read waits for this, so a test can act while the read is under way. */
let listGate: Promise<void>;
/** The key of each list read. */
let listReads: Array<string | null>;
let requests: Array<Record<string, unknown>>;
/** The key of each responses call. */
let requestKeys: Array<string | null>;
/** The host's store of the request log. */
const capture = vi.fn(async (_channel: string, _entry: unknown): Promise<void> => {});
/** How OpenAI answers a responses call. */
let answer: (body: Record<string, unknown>) => Response;
let createAdapter: () => Promise<LlmProviderAdapter | null>;
let uiAction: (id: string, input?: unknown) => Promise<unknown>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const message = (text: string) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});
const toolCall = (args: string) => ({
  id: "fc_1",
  type: "function_call",
  call_id: "call_1",
  name: "look",
  arguments: args,
});
const response = (output: unknown[], over: Record<string, unknown> = {}) => ({
  id: "resp_1",
  object: "response",
  status: "completed",
  incomplete_details: null,
  output,
  ...over,
});
const CUT_OFF = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };

const defaultModel = async () => (await createAdapter())!.defaultModel;
/** A promise and the function that fulfils it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Load the connector as a newly started process does: nothing read yet. */
async function startProcess() {
  vi.resetModules();
  const { register } = await import("../register");
  const actions: Record<string, (input: unknown) => Promise<unknown>> = {};
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:openai-connection": {
      readRowFromDatabase: () => row,
      read: () => row,
      // Like the host's store: a missing value keeps the saved one.
      update: async (input: Row) => {
        const given = Object.entries(input).filter(([, value]) => value !== undefined);
        row = { ...row, ...Object.fromEntries(given) };
      },
      clear: async () => {
        row = { defaultModel: row.defaultModel };
      },
    },
    "@cinatra-ai/host:connector-config": {},
    "@cinatra-ai/host:notifications": { create: async () => {} },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "nango-system": {
      isNangoConfigured: () => serviceKey !== null,
      getPrimarySavedNangoConnection: () => ({ providerConfigKey: "p", connectionId: "c" }),
      getNangoCredentials: async () => ({ apiKey: serviceKey }),
      deleteNangoConnection: async () => {},
      clearNangoConnectionRecords: async () => {},
      providerConfigKeys: {},
      connectionIds: {},
    },
  };
  register({
    capabilities: {
      registerProvider: (capability: string, provider: { impl: Record<string, unknown> }) => {
        if (capability === "llm-provider-adapter") {
          createAdapter = provider.impl.createAdapter as typeof createAdapter;
        }
      },
      resolveProviders: (capability: string) =>
        services[capability] ? [{ packageName: "host", impl: services[capability] }] : [],
    },
    ui: {
      registerSetupSurface: () => {},
      registerSettingsSurface: () => {},
      registerAction: (action: { id: string; handler: (input: unknown) => Promise<unknown> }) => {
        actions[action.id] = action.handler;
      },
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, capture },
  } as never);
  uiAction = (id, input = {}) => actions[id](input);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  row = { apiKey: "made-up-key", defaultModel: "" };
  listed = LISTED;
  listGate = Promise.resolve();
  listReads = [];
  requests = [];
  requestKeys = [];
  serviceKey = null;
  capture.mockReset().mockResolvedValue(undefined);
  answer = () => json(response([message("ok")]));
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).pathname === "/v1/models") {
      const list = listed;
      listReads.push(new Headers(init?.headers).get("authorization"));
      await new Promise<void>((resolve, reject) => {
        void listGate.then(resolve);
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
      if (typeof list === "function") return list();
      if (list === "unreadable") return json({ error: { message: "made-up-key has no list" } }, 503);
      return json({ data: list.map((id) => ({ id })) });
    }
    // Refuses a key that cannot be sent, as the real one does.
    requestKeys.push(new Headers(init?.headers).get("authorization"));
    requests.push(JSON.parse(String(init?.body)));
    return answer(requests[requests.length - 1]);
  });
  await startProcess();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the class rule", () => {
  it("takes the newest Astra model and no other line", () => {
    expect(newestAstraModel(LISTED)).toBe("gpt-6.3-astra");
  });

  it("compares versions as numbers", () => {
    expect(newestAstraModel(["gpt-6.9-astra", "gpt-6.10-astra"])).toBe("gpt-6.10-astra");
    expect(newestAstraModel(["gpt-6.10-astra", "gpt-7-astra"])).toBe("gpt-7-astra");
  });

  it.each([
    "gpt-9-astra-preview",
    "gpt-9-astra-2027-09-01",
    "gpt-9-astra-mini",
    "gpt-9-astra-codex",
    "gpt-9-sol",
    "gpt-9-pro",
    "gpt-9",
    "gpt-astra-latest",
  ])("never takes %s", (id) => {
    expect(newestAstraModel([id])).toBeNull();
    expect(newestAstraModel([id, "gpt-6.3-astra"])).toBe("gpt-6.3-astra");
  });
});

describe("the default model of a connection without a chosen model", () => {
  it("is a newer model a day after OpenAI lists it, and the call is sent to it", async () => {
    expect(await defaultModel()).toBe("gpt-6.3-astra");
    listed = [...LISTED, "gpt-9.1-astra"];
    vi.advanceTimersByTime(DAY_MS);
    const adapter = (await createAdapter())!;
    expect(adapter.defaultModel).toBe("gpt-9.1-astra");
    await adapter.generate({ system: "s", prompt: "u" });
    // A caller that passes an empty model gets the default as well.
    await adapter.generate({ system: "s", prompt: "u", model: "" });
    expect(requests.map((body) => body.model)).toEqual(["gpt-9.1-astra", "gpt-9.1-astra"]);
  });

  it("comes from one read a day", async () => {
    await defaultModel();
    vi.advanceTimersByTime(DAY_MS - 1);
    await defaultModel();
    expect(listReads).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await defaultModel();
    expect(listReads).toHaveLength(2);
  });

  it("comes from one read for calls that arrive while it is under way", async () => {
    const { opened, open } = gate();
    listGate = opened;
    const calls = [defaultModel(), defaultModel(), defaultModel()];
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    open();
    expect(new Set(await Promise.all(calls))).toEqual(new Set(["gpt-6.3-astra"]));
    expect(listReads).toHaveLength(1);
  });

  it.each([
    ["the list cannot be read", "unreadable" as const],
    ["no listed model belongs to the class", ["gpt-ultra", "gpt-9-astra-preview"]],
  ])("is the declared one in a new process when %s, with one read and one log line", async (_case, list) => {
    listed = list;
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_OPENAI_MODEL);
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_OPENAI_MODEL);
    expect(listReads).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the list cannot be read", "unreadable" as const],
    ["no listed model belongs to the class", ["gpt-ultra", "gpt-9-astra-preview"]],
  ])("stays the last answer of the process when %s, with one read and one log line", async (_case, list) => {
    listed = [...LISTED, "gpt-9.1-astra"];
    await defaultModel();
    listed = list;
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("gpt-9.1-astra");
    expect(await defaultModel()).toBe("gpt-9.1-astra");
    expect(listReads).toHaveLength(2);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("is the declared one after a restart without a readable list, until the next read", async () => {
    listed = [...LISTED, "gpt-9.1-astra"];
    await defaultModel();
    listed = "unreadable";
    await startProcess();
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_OPENAI_MODEL);
    listed = [...LISTED, "gpt-9.1-astra"];
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("gpt-9.1-astra");
  });

  it("does not wait for the list longer than five seconds", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    listGate = new Promise(() => {});
    const model = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    limit.abort(new DOMException("too late", "TimeoutError"));
    expect(await model).toBe(DECLARED_DEFAULT_OPENAI_MODEL);
    expect(timeout.mock.calls).toEqual([[5_000]]);
  });

  it("neither waits for the request log nor writes to it", async () => {
    capture.mockReturnValue(new Promise(() => {}));
    row = { apiKey: "made-up-key", loggingEnabled: true };
    expect(await defaultModel()).toBe("gpt-6.3-astra");
    listed = "unreadable";
    vi.advanceTimersByTime(DAY_MS);
    expect(await defaultModel()).toBe("gpt-6.3-astra");
    expect(listReads).toHaveLength(2);
    expect(capture).not.toHaveBeenCalled();
    // The log is on: a call to a model writes to it.
    capture.mockResolvedValue(undefined);
    await (await createAdapter())!.generate({ system: "s", prompt: "u" });
    expect(capture).toHaveBeenCalled();
  });

  it("leaves the key out of the log line about a failed read", async () => {
    listed = "unreadable";
    await defaultModel();
    row = { apiKey: "made-up-key\nsecond line" };
    await defaultModel();
    const lines = vi.mocked(console.warn).mock.calls.map((line) => line.join(" "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("HTTP 503");
    expect(lines.join()).not.toContain("made-up-key");
  });

  it("belongs to the key and its project: another one reads its own list", async () => {
    listed = [...LISTED, "gpt-9.1-astra"];
    await defaultModel();
    listed = "unreadable";
    row = { apiKey: "other-made-up-key" };
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_OPENAI_MODEL);
    row = { apiKey: "made-up-key", projectId: "proj_2" };
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_OPENAI_MODEL);
    expect(listReads).toEqual(["Bearer made-up-key", "Bearer other-made-up-key", "Bearer made-up-key"]);
  });

  it("does not change for a new key when a read with the former key ends later", async () => {
    const { opened, open } = gate();
    listGate = opened;
    listed = [...LISTED, "gpt-9.1-astra"];
    const late = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    listGate = Promise.resolve();
    listed = [...LISTED, "gpt-7-astra"];
    row = { apiKey: "other-made-up-key" };
    expect(await defaultModel()).toBe("gpt-7-astra");
    open();
    expect(await late).toBe("gpt-9.1-astra");
    expect(await defaultModel()).toBe("gpt-7-astra");
  });

  it("is found by the read of the select too, which is the only one", async () => {
    listed = "unreadable";
    await defaultModel();
    listed = [...LISTED, "gpt-9.1-astra"];
    const { options } = (await uiAction("listModels")) as { options: Array<{ label: string }> };
    expect(options[0].label).toContain("gpt-9.1-astra");
    expect(await defaultModel()).toBe("gpt-9.1-astra");
    expect(listReads).toHaveLength(2);
    await startProcess();
    await uiAction("listModels");
    await defaultModel();
    expect(listReads).toHaveLength(3);
  });

  it("comes from one read also when the select and a save need the list meanwhile", async () => {
    const { opened, open } = gate();
    listGate = opened;
    const model = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    // OpenAI lists a newer model from now on: a read of its own would find it.
    listed = [...LISTED, "gpt-9.1-astra"];
    const options = uiAction("listModels") as Promise<{ options: Array<{ label: string }> }>;
    const saved = uiAction("saveConnection", { projectId: "" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    open();
    expect(await model).toBe("gpt-6.3-astra");
    expect((await options).options[0].label).toBe("Latest (gpt-6.3-astra)");
    expect(await saved).toEqual({ banner: "saved" });
    expect(listReads).toHaveLength(1);
    // The next read is a new one.
    expect(((await uiAction("listModels")) as Awaited<typeof options>).options[0].label).toBe("Latest (gpt-9.1-astra)");
    expect(await defaultModel()).toBe("gpt-9.1-astra");
    expect(listReads).toHaveLength(2);
  });

  it("is not read again that day after a failed read of the select", async () => {
    listed = "unreadable";
    await expect(uiAction("listModels")).rejects.toThrow();
    await defaultModel();
    expect(listReads).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it("is called with the key it was found with, also when that key is replaced meanwhile", async () => {
    serviceKey = "made-up-service-key";
    const { opened, open } = gate();
    listGate = opened;
    const { callOpenAIResponsesDetailed } = await import("../index");
    const called = callOpenAIResponsesDetailed({ system: "s", user: "u" });
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    serviceKey = "other-made-up-key";
    open();
    await called;
    expect([listReads, requestKeys]).toEqual([["Bearer made-up-service-key"], ["Bearer made-up-service-key"]]);
  });

  it("is not asked for without a key", async () => {
    row = {};
    expect(await createAdapter()).toBeNull();
    expect(listReads).toEqual([]);
  });
});

describe("a chosen model", () => {
  it("stays, and the list is not read", async () => {
    row = { apiKey: "made-up-key", defaultModel: "gpt-5.5" };
    expect(await defaultModel()).toBe("gpt-5.5");
    expect(listReads).toEqual([]);
  });

  it("ends when a person saves \"Latest\", which the select offers with its model", async () => {
    row = { apiKey: "made-up-key", defaultModel: "gpt-5.5" };
    expect(await uiAction("currentConfig")).toMatchObject({ defaultModel: "gpt-5.5" });
    const { options } = (await uiAction("listModels")) as { options: Array<{ value: string; label: string }> };
    expect(options[1]).toEqual({ value: "latest", label: "Latest (gpt-6.3-astra)" });
    expect(await uiAction("saveConnection", { defaultModel: "latest" })).toEqual({ banner: "saved" });
    expect(row.defaultModel).toBe("");
    expect(await uiAction("currentConfig")).toMatchObject({ defaultModel: "latest" });
    expect(await defaultModel()).toBe("gpt-6.3-astra");
  });

  it("is what a person selects, and a later save of another field keeps it", async () => {
    await uiAction("saveConnection", { defaultModel: "gpt-5.5" });
    expect(row.defaultModel).toBe("gpt-5.5");
    await uiAction("saveConnection", { projectId: "proj_1" });
    expect(row).toMatchObject({ defaultModel: "gpt-5.5", projectId: "proj_1" });
  });

  it("is not made by a first save that names none", async () => {
    row = {};
    await uiAction("saveConnection", { apiKey: "made-up-key" });
    expect(row).toMatchObject({ apiKey: "made-up-key", defaultModel: "" });
    expect(await defaultModel()).toBe("gpt-6.3-astra");
  });

  it("is not made when the key is replaced while its list is read", async () => {
    const { opened, open } = gate();
    listGate = opened;
    const saved = uiAction("saveConnection", { defaultModel: "gpt-5.5" });
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    row = { ...row, apiKey: "other-made-up-key" };
    open();
    expect(await saved).toMatchObject({ banner: "error", message: expect.stringContaining("replaced meanwhile") });
    expect(row).toMatchObject({ apiKey: "other-made-up-key", defaultModel: "" });
  });

  it("comes first in the select, so a form that could not load the saved values keeps it", async () => {
    row = { apiKey: "made-up-key", defaultModel: "gpt-5.4-mini" };
    listed = [...LISTED, "gpt-5.4-mini"];
    const { options } = (await uiAction("listModels")) as { options: Array<{ value: string }> };
    expect(options.map(({ value }) => value)).toEqual(["gpt-5.4-mini", "latest", ...LISTED]);
    // The form takes the declared default before the first option.
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    const field = manifest.cinatra.configSchema.fields.find((f: { key?: string }) => f.key === "defaultModel");
    expect(field).toMatchObject({ optionsAction: "listModels" });
    expect(field).not.toHaveProperty("defaultValue");
    expect(await uiAction("saveConnection", { projectId: "proj_1", defaultModel: options[0].value })).toEqual({ banner: "saved" });
    expect(row).toMatchObject({ defaultModel: "gpt-5.4-mini", projectId: "proj_1" });
  });

  it.each([
    ["no JSON", () => new Response('{"data": [{"id"')],
    ["no list", () => json({ object: "list" })],
    ["a list without a model", () => json({ data: [] })],
    ["entries without an id", () => json({ data: [{ id: "gpt-6.3-astra" }, {}] })],
    ["a refusal", () => json({ error: { message: "no" } }, 401)],
  ])("stays, and nothing is saved, when OpenAI answers with %s", async (_case, list) => {
    row = { apiKey: "made-up-key", defaultModel: "gpt-5.5" };
    listed = list;
    expect(await uiAction("saveConnection", { projectId: "proj_1" })).toMatchObject({ banner: "error" });
    expect(row).toEqual({ apiKey: "made-up-key", defaultModel: "gpt-5.5" });
    await expect(uiAction("listModels")).rejects.toThrow();
  });

  it("ends when the key does not list it", async () => {
    row = { apiKey: "made-up-key", defaultModel: "gpt-5.5" };
    listed = ["gpt-6.3-astra"];
    await uiAction("saveConnection", {});
    expect(row.defaultModel).toBe("");
  });
});

describe("effort, output limit and tier of a call", () => {
  const send = async (over: Record<string, unknown>) => {
    await (await createAdapter())!.generate({ system: "s", prompt: "u", ...over });
    return requests[requests.length - 1];
  };

  it.each([
    ["gpt-6.3-astra", undefined, "medium"],
    ["gpt-6.3-astra", "low", "low"],
    ["gpt-5.4-mini", "high", "high"],
    ["gpt-5.5-pro", undefined, "medium"],
    ["gpt-5.5-pro", "low", undefined],
    ["gpt-5-pro", "medium", undefined],
    ["gpt-5-pro", "high", "high"],
    ["gpt-4o", "high", undefined],
    ["gpt-4.1-mini", undefined, undefined],
    ["gpt-5-chat-latest", undefined, undefined],
    ["something-else", "low", undefined],
  ])("%s with effort %s asked is sent %s", async (model, reasoningEffort, sent) => {
    expect((await send({ model, reasoningEffort })).reasoning).toEqual(sent && { effort: sent });
  });

  it.each([
    ["gpt-6.3-astra", 80, 25_080],
    ["gpt-6.3-astra", 120_000, 128_000],
    ["gpt-6.3-astra", 200_000, 128_000],
    ["gpt-4o", 80, 80],
    ["something-else", 80, 80],
    ["gpt-6.3-astra", undefined, undefined],
  ])("%s with an answer limit of %s is sent %s", async (model, maxTokens, sent) => {
    expect((await send({ model, maxTokens })).max_output_tokens).toBe(sent);
  });

  it.each([
    ["gpt-6.3-astra", "flex", "default"],
    ["gpt-6.2-sol", "flex", "default"],
    ["gpt-7-astra", "flex", "default"],
    ["gpt-6.1-sol", "flex", "flex"],
    ["gpt-5.5", "flex", "flex"],
    ["gpt-6.3-astra", "priority", "priority"],
  ] as const)("%s on a connection set to %s runs on %s", async (model, serviceTier, sent) => {
    row = { ...row, serviceTier };
    expect((await send({ model })).service_tier).toBe(sent);
  });

  it("are the same for a stream and for a file input", async () => {
    row = { ...row, serviceTier: "flex" };
    const expected = {
      model: "gpt-6.3-astra",
      max_output_tokens: 25_080,
      reasoning: { effort: "medium" },
      service_tier: "default",
    };
    const adapter = (await createAdapter())!;
    await adapter.generateWithFileInput!({ system: "s", prompt: "u", fileId: "file_1", maxTokens: 80 });
    expect(requests[0]).toMatchObject(expected);
    answer = () => json({}, 400);
    await adapter.stream({ system: "s", messages: [], maxTokens: 80, ...listeners() });
    expect(requests[1]).toMatchObject(expected);
  });
});

function listeners() {
  return {
    onStepStart: vi.fn(),
    onStepEnd: vi.fn(),
    onTextDelta: vi.fn(),
    onToolCall: vi.fn(),
    onToolResult: vi.fn(),
    onUsageData: vi.fn(),
    onError: vi.fn(),
  };
}

/** A stream that ends with `last`. */
function stream(last: { type: string; response: unknown }, item: Record<string, unknown>) {
  const events: Array<Record<string, unknown>> = [
    { type: "response.created", response: response([], { status: "in_progress" }) },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], arguments: "" } },
    ...(item.type === "message"
      ? [
          {
            type: "response.content_part.added",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          },
          { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "half" },
        ]
      : [{ type: "response.function_call_arguments.delta", output_index: 0, delta: item.arguments }]),
    last,
  ];
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("an answer that was cut off", () => {
  const execute = vi.fn(async () => ({}));
  const tools = [{ name: "look", description: "d", parameters: { type: "object" }, execute }] as never;
  beforeEach(() => execute.mockClear());

  it("is reported by a plain call and by a file input", async () => {
    answer = () => json(response([message("half")], CUT_OFF));
    const adapter = (await createAdapter())!;
    const expected = { text: "half", status: "incomplete", incompleteReason: "max_output_tokens" };
    expect(await adapter.generate({ system: "s", prompt: "u" })).toMatchObject(expected);
    expect(
      await adapter.generateWithFileInput!({ system: "s", prompt: "u", fileId: "file_1" }),
    ).toMatchObject(expected);
  });

  it("runs no tool in a plain call", async () => {
    answer = () => json(response([toolCall('{"a":')], CUT_OFF));
    const adapter = (await createAdapter())!;
    const result = await adapter.generate({ system: "s", prompt: "u", tools, maxSteps: 3 });
    expect(result).toMatchObject({ text: null, status: "incomplete" });
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["in its text", message("half")],
    ["in a tool call", toolCall('{"a":')],
  ])("ends a stream with an error and runs no tool, %s", async (_case, item) => {
    const usage = { input_tokens: 3, output_tokens: 5 };
    answer = () => stream({ type: "response.incomplete", response: response([item], { ...CUT_OFF, usage }) }, item);
    const heard = listeners();
    await (await createAdapter())!.stream({ system: "s", messages: [], tools, ...heard });
    expect(heard.onError).toHaveBeenCalledTimes(1);
    expect(heard.onError.mock.calls[0][0].message).toContain("max_output_tokens");
    expect(heard.onUsageData).toHaveBeenCalledWith(expect.objectContaining({ outputTokens: 5 }));
    expect(heard.onTextDelta.mock.calls).toEqual(item.type === "message" ? [["half"]] : []);
    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("is not what a complete answer is taken for", async () => {
    const item = message("half");
    answer = () => stream({ type: "response.completed", response: response([item]) }, item);
    const heard = listeners();
    const adapter = (await createAdapter())!;
    await adapter.stream({ system: "s", messages: [], ...heard });
    expect(heard.onError).not.toHaveBeenCalled();
    answer = () => json(response([item]));
    expect(await adapter.generate({ system: "s", prompt: "u" })).toMatchObject({
      status: "completed",
      incompleteReason: null,
    });
  });
});

describe("an error of OpenAI", () => {
  const sentence = "OpenAI refused to list its models (HTTP 401). Check the API key, the project and the organization.";

  it("is shown on the setup page and in the address with a sentence of our own", async () => {
    listed = () => json({ error: { message: "Incorrect API key provided: made-up-key" } }, 401);
    const shown = { banner: "error", error: sentence, message: sentence };
    expect(await uiAction("saveConnection", {})).toEqual(shown);
    expect(await uiAction("saveConnection", { apiKey: "made-up-key" })).toEqual(shown);
    await expect(uiAction("listModels")).rejects.toThrow(sentence);
    const { makeOpenAIConnectionActions } = await import("../actions-core");
    const redirected = await makeOpenAIConnectionActions(async () => {})
      .saveConnection(new FormData())
      .catch((error) => error.digest as string);
    expect(redirected).toContain(encodeURIComponent(sentence));
    expect(redirected).not.toContain("made-up-key");
  });

  it("about a key that cannot be sent, or that cannot be read, does not show the key", async () => {
    row = { apiKey: "made-up-key\nsecond line", defaultModel: "" };
    const unread = "OpenAI's model list could not be read. Try again later.";
    expect(await uiAction("saveConnection", {})).toEqual({ banner: "error", error: unread, message: unread });
    await expect(uiAction("listModels")).rejects.toThrow(unread);
    const deps = (await import("../index")).getOpenAIDeps();
    vi.spyOn(deps.nango, "isConfigured").mockReturnValue(true);
    vi.spyOn(deps.nango, "getCredentials").mockRejectedValue(new Error("no such key: made-up-key"));
    for (const action of ["listModels", "connectionStatus"]) {
      await expect(uiAction(action)).rejects.toThrow(/^The saved OpenAI key could not be read\.$/);
    }
    row = {};
    const unchecked = "Unable to validate the OpenAI API connection.";
    expect(await uiAction("saveConnection", {})).toEqual({ banner: "error", error: unchecked, message: unchecked });
    row = { apiKey: "made-up-key", defaultModel: "" };
    expect(await uiAction("saveConnection", {})).toEqual({ banner: "error", error: "Unable to save the OpenAI settings." });
  });

  it.each([
    ["that quotes it", "made-up-key", 1],
    ["about a key that cannot be sent", "made-up-key\nsecond line", 0],
  ])("%s leaves the key out of the request log, the server's log and the error itself", async (_case, apiKey, sent) => {
    const server = vi.spyOn(console, "error").mockImplementation(() => {});
    row = { apiKey, defaultModel: "gpt-5.5", loggingEnabled: true };
    answer = () => json({ error: { message: "Incorrect API key provided: made-up-key" } }, 401);
    const adapter = (await createAdapter())!;
    const { callOpenAIResponsesDetailed } = await import("../index");
    const heard = listeners();
    const errors = [
      await adapter.generate({ system: "s", prompt: "u" }).catch((error) => error),
      await adapter.generateWithFileInput!({ system: "s", prompt: "u", fileId: "f" }).catch((error) => error),
      await callOpenAIResponsesDetailed({ system: "s", user: "u" }).catch((error) => error),
      await adapter.stream({ system: "s", messages: [], ...heard }).then(() => heard.onError.mock.calls[0][0]),
    ];
    expect(requests).toHaveLength(4 * sent);
    expect(server).toHaveBeenCalled();
    const text = inspect([errors, capture.mock.calls, server.mock.calls], { depth: 9, showHidden: true });
    expect(text).toContain("[API key]");
    expect(text).not.toMatch(/made-up-key|second line/);
  });

  it("carries its status, also from the connector's own responses call", async () => {
    answer = () => json({ error: { message: "The model `gpt-5.5` does not exist" } }, 404);
    const expected = { status: 404, message: expect.stringContaining("gpt-5.5") };
    const adapter = (await createAdapter())!;
    await expect(adapter.generate({ system: "s", prompt: "u", model: "gpt-5.5" })).rejects.toMatchObject(expected);
    const heard = listeners();
    await adapter.stream({ system: "s", messages: [], model: "gpt-5.5", ...heard });
    expect(heard.onError.mock.calls[0][0]).toMatchObject(expected);
    const { callOpenAIResponsesDetailed } = await import("../index");
    await expect(callOpenAIResponsesDetailed({ system: "s", user: "u" })).rejects.toMatchObject(expected);
  });

  it("the connector's own responses call uses the default model, medium and the room for the thinking", async () => {
    const { callOpenAIResponsesDetailed } = await import("../index");
    await callOpenAIResponsesDetailed({ system: "s", user: "u", maxOutputTokens: 80 });
    await callOpenAIResponsesDetailed({ system: "s", user: "u" });
    expect(requests[0]).toMatchObject({
      model: "gpt-6.3-astra",
      reasoning: { effort: "medium" },
      max_output_tokens: 25_080,
    });
    expect(requests[1]).not.toHaveProperty("max_output_tokens");
  });
});

it("withoutKey cleans an error in place, its stack and its cause included, and copies the rest", () => {
  const cause = new Error("about made-up-key");
  const error = Object.assign(new TypeError("made-up-key"), { status: 401, cause, error: { message: "made-up-key" } });
  // The runtime writes the message into the stack at the first look.
  expect(`${error.stack}${cause.stack}`).toContain("made-up-key");
  expect(withoutKey(error, "made-up-key")).toBe(error);
  expect(error).toMatchObject({ status: 401, message: "[API key]", error: { message: "[API key]" } });
  expect(`${error.stack}${cause.message}${cause.stack}`).not.toContain("made-up-key");
  const body = { a: ["made-up-key", 1, null] };
  expect(withoutKey(body, "made-up-key")).toEqual({ a: ["[API key]", 1, null] });
  expect(body.a[0]).toBe("made-up-key");
  expect(withoutKey("text", undefined)).toBe("text");
  // The runtime's own error of an aborted call has a read-only message.
  const aborted = new AbortController();
  aborted.abort();
  expect(withoutKey(aborted.signal.reason, "made-up-key")).toMatchObject({ name: "AbortError" });
  expect(withoutKey(new DOMException("made-up-key"), "made-up-key").message).toBe("[API key]");
});

it("the visible models include a version without a minor number", async () => {
  const { filterVisibleOpenAIModels } = await import("../index");
  expect(filterVisibleOpenAIModels(["gpt-5", "gpt-5.3", "gpt-5.4", "gpt-7-astra", "gpt-4o"])).toEqual([
    "gpt-5.4",
    "gpt-7-astra",
  ]);
});

it("the declared default equals the manifest's, and the model own agents name stays allowed", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const { models } = manifest.cinatra.llmProvider;
  expect(models.default).toBe(DECLARED_DEFAULT_OPENAI_MODEL);
  expect(models.allowed).toEqual(expect.arrayContaining([DECLARED_DEFAULT_OPENAI_MODEL, "gpt-5.5"]));
});
