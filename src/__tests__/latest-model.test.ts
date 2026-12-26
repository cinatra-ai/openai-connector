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
  projectId?: string;
  organizationId?: string;
  defaultModel?: string;
  serviceTier?: "default" | "flex" | "priority";
  loggingEnabled?: boolean;
  lastValidatedAt?: string;
};

let row: Row;
/** What OpenAI lists, or its whole answer. */
let listed: string[] | "unreadable" | (() => Response);
/** The key the connection service keeps. */
let serviceKey: string | null;
/** The key that service keeps in its cache. */
let cachedServiceKey: string | null;
/** A list read waits for this, so a test can act while the read is under way. */
let listGate: Promise<void>;
let keyGate: () => Promise<void>;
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
    "@cinatra-ai/host:connector-config": {
      read: () => row,
      write: (_id: string, value: Row) => { row = value; },
    },
    "@cinatra-ai/host:notifications": { create: async () => {} },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "nango-system": {
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => serviceKey && { providerConfigKey: "p", connectionId: "c" },
      ensureNangoIntegration: async () => {},
      importNangoConnection: async ({ credentials }: { credentials: { apiKey: string } }) => {
        serviceKey = credentials.apiKey;
      },
      saveNangoConnectionRecord: async () => {},
      // Answers from its cache, when that holds a key, unless the caller asks for a fresh read.
      getNangoCredentials: async (_provider: string, _connection: string, opts?: { forceRefresh?: boolean }) => {
        const apiKey = opts?.forceRefresh ? serviceKey : (cachedServiceKey ?? serviceKey);
        await keyGate();
        return { apiKey };
      },
      deleteNangoConnection: async () => { serviceKey = null; },
      clearNangoConnectionRecords: async () => {},
      providerConfigKeys: { openai: "p" },
      connectionIds: { openai: "c" },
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
  row = { defaultModel: "" };
  listed = LISTED;
  listGate = Promise.resolve();
  keyGate = async () => {};
  listReads = [];
  requests = [];
  requestKeys = [];
  serviceKey = "made-up-key";
  cachedServiceKey = null;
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
    requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : {});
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
    row = { loggingEnabled: true };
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
    serviceKey = "made-up-key\nsecond line";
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
    serviceKey = "other-made-up-key";
    expect(await defaultModel()).toBe(DECLARED_DEFAULT_OPENAI_MODEL);
    serviceKey = "made-up-key";
    row = { projectId: "proj_2" };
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
    serviceKey = "other-made-up-key";
    expect(await defaultModel()).toBe("gpt-7-astra");
    open();
    expect(await late).toBe("gpt-9.1-astra");
    expect(await defaultModel()).toBe("gpt-7-astra");
  });

  it("comes from one read also when somebody else needs the list meanwhile", async () => {
    const { listAvailableOpenAIModels } = await import("../index");
    const { opened, open } = gate();
    listGate = opened;
    const model = defaultModel();
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    // OpenAI lists a newer model from now on: a read of its own would find it.
    listed = [...LISTED, "gpt-9.1-astra"];
    const list = listAvailableOpenAIModels({});
    const options = uiAction("listModels") as Promise<{ options: unknown[] }>;
    await new Promise((resolve) => setTimeout(resolve, 0));
    open();
    expect(await model).toBe("gpt-6.3-astra");
    expect(await list).toEqual(LISTED);
    expect((await options).options).toHaveLength(LISTED.length + 1);
    expect(listReads).toHaveLength(1);
    // The next read is a new one, and it counts for the calls too.
    expect(await (await createAdapter())!.listModels!()).toContain("gpt-9.1-astra");
    expect(await defaultModel()).toBe("gpt-9.1-astra");
    expect(listReads).toHaveLength(2);
  });

  it("is found by the read of the select too, which is the only one", async () => {
    await startProcess();
    expect(((await uiAction("listModels")) as { options: unknown[] }).options[0]).toEqual({
      value: "latest",
      label: "Latest (gpt-6.3-astra)",
    });
    await defaultModel();
    expect(listReads).toHaveLength(1);
  });

  it("is not read again that day after somebody else's failed read", async () => {
    const { listAvailableOpenAIModels } = await import("../index");
    listed = "unreadable";
    await expect(listAvailableOpenAIModels({})).rejects.toMatchObject({ name: "ModelListError", status: 503 });
    await defaultModel();
    expect(listReads).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, "Check the API key, the project and the organization."],
    [403, "Check the API key, the project and the organization."],
    [429, "Try again later."],
  ])("an error of the list with status %s says: %s", async (status, advice) => {
    const { listAvailableOpenAIModels } = await import("../index");
    listed = () => json({ error: { message: "no" } }, status);
    await expect(listAvailableOpenAIModels({})).rejects.toThrow(`(HTTP ${status}). ${advice}`);
  });

  it.each([
    ["no JSON", () => new Response('{"data": [{"id"')],
    ["no list", () => json({ object: "list" })],
    ["a list without a model", () => json({ data: [] })],
    ["entries without an id", () => json({ data: [{ id: "gpt-6.3-astra" }, {}] })],
    ["a blank id alone", () => json({ data: [{ id: "  " }] })],
    ["a blank id among others", () => json({ data: [{ id: "gpt-9.2-astra" }, { id: " " }] })],
  ])("does not come from an answer with %s, which is an error and no list", async (_case, list) => {
    const { listAvailableOpenAIModels } = await import("../index");
    listed = [...LISTED, "gpt-9.1-astra"];
    await defaultModel();
    listed = list;
    await expect(listAvailableOpenAIModels({})).rejects.toThrow(/^OpenAI's model list could not be read/);
    expect(await defaultModel()).toBe("gpt-9.1-astra");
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
    serviceKey = null;
    expect(await createAdapter()).toBeNull();
    expect(listReads).toEqual([]);
  });
});

/** Hold a save at its first read, of the saved key or with a new key of the list, let another person's action run to its end, then go on. */
async function saveDuring(fields: Row, action: "saveConnection" | "clearConnection", input: object) {
  const { opened, open } = gate();
  const held = vi.fn(() => opened);
  keyGate = held;
  listGate = opened;
  listReads = [];
  const saved = uiAction("saveConnection", fields);
  await vi.waitFor(() => expect(held.mock.calls.length + listReads.length).toBe(1));
  keyGate = async () => {};
  listGate = Promise.resolve();
  expect(await uiAction(action, input)).toEqual({ banner: action === "saveConnection" ? "saved" : "cleared" });
  const changed = { ...row };
  const changedKey = serviceKey;
  open();
  return { result: await saved, changed, changedKey };
}

describe("a chosen model", () => {
  it("stays, and the list is not read", async () => {
    row = { defaultModel: "gpt-5.5" };
    expect(await defaultModel()).toBe("gpt-5.5");
    expect(listReads).toEqual([]);
  });

  it("ends when a person saves \"Latest\", which the select offers with its model", async () => {
    row = { defaultModel: "gpt-5.5" };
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
    serviceKey = null;
    row = {};
    expect(await uiAction("currentConfig")).toMatchObject({ defaultModel: "latest" });
    expect(listReads).toEqual([]);
    await uiAction("saveConnection", { apiKey: "made-up-key" });
    expect(row).toMatchObject({ defaultModel: "" });
    expect(await uiAction("currentConfig")).toMatchObject({ defaultModel: "latest" });
    expect(await defaultModel()).toBe("gpt-6.3-astra");
  });

  it("comes first in the select, so a form that could not load the saved values keeps it", async () => {
    row = { defaultModel: "gpt-5.4-mini" };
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
    row = { defaultModel: "gpt-5.5" };
    listed = list;
    expect(await uiAction("saveConnection", { projectId: "proj_1" })).toMatchObject({ banner: "error" });
    expect(row).toEqual({ defaultModel: "gpt-5.5" });
    await expect(uiAction("listModels")).rejects.toThrow();
  });

  it("that is new and that the key does not list is refused, and nothing is saved", async () => {
    row = { defaultModel: "gpt-5.5" };
    expect(await uiAction("saveConnection", { apiKey: "other-made-up-key", defaultModel: "gpt-9-sol" })).toMatchObject({
      banner: "error",
      message: expect.stringContaining('does not list the model "gpt-9-sol"'),
    });
    expect(serviceKey).toBe("made-up-key");
    expect(row).toEqual({ defaultModel: "gpt-5.5" });
  });

  it("stays when a new key does not list it, until a person chooses another one", async () => {
    row = { defaultModel: "gpt-5.5" };
    listed = ["gpt-6.3-astra"];
    expect(await uiAction("saveConnection", { apiKey: "other-made-up-key", defaultModel: "gpt-5.5" })).toEqual({ banner: "saved" });
    expect(serviceKey).toBe("other-made-up-key");
    expect(row).toMatchObject({ defaultModel: "gpt-5.5" });
  });

  it.each([
    ["names no model", {}, "gpt-5.5"],
    ["names the former one", { defaultModel: "gpt-5.5" }, "gpt-5.5"],
    ["still shows Latest", { defaultModel: "latest" }, ""],
  ])("stays when another person saves it during a save that %s", async (_case, fields, before) => {
    for (const [change, outcome] of [
      // Another project is another connection, so that save is refused.
      [{ projectId: "proj_1" }, { banner: "error", message: expect.stringContaining("changed or disconnected meanwhile") }],
      // The connection is the same, so the save goes through and keeps the other person's model.
      [{ serviceTier: "flex" }, { banner: "saved" }],
    ] as const) {
      row = { defaultModel: before, serviceTier: "default" };
      const { result, changed } = await saveDuring({ ...change, ...fields }, "saveConnection", { defaultModel: "gpt-6.2-sol" });
      expect(changed.defaultModel).toBe("gpt-6.2-sol");
      expect(result).toMatchObject(outcome);
      expect(row.defaultModel).toBe("gpt-6.2-sol");
      expect(row.projectId).toBeUndefined();
      expect(row.serviceTier).toBe(outcome.banner === "saved" ? "flex" : "default");
    }
  });
});

describe("a save without a new key", () => {
  beforeEach(() => {
    row = { defaultModel: "" };
    serviceKey = "made-up-service-key";
  });

  it("reads the list with the key of the calls, as the select does", async () => {
    const { options } = (await uiAction("listModels")) as { options: Array<{ value: string }> };
    expect(options.map(({ value }) => value)).toContain("gpt-6.2-sol");
    expect(await uiAction("saveConnection", { defaultModel: "gpt-6.2-sol" })).toEqual({ banner: "saved" });
    expect(new Set(listReads)).toEqual(new Set(["Bearer made-up-service-key"]));
    expect(serviceKey).toBe("made-up-service-key");
    expect(row).toMatchObject({ defaultModel: "gpt-6.2-sol" });
  });

  it("reads the list with the key another person has just saved, not with a cached one", async () => {
    cachedServiceKey = serviceKey;
    expect(await uiAction("saveConnection", { apiKey: "other-made-up-key" })).toEqual({ banner: "saved" });
    listReads = [];
    await uiAction("listModels");
    expect(await uiAction("saveConnection", { defaultModel: "gpt-6.2-sol" })).toEqual({ banner: "saved" });
    expect(new Set(listReads)).toEqual(new Set(["Bearer other-made-up-key"]));
  });

  it("is told that the saved key cannot be read, and nothing is saved", async () => {
    const deps = (await import("../index")).getOpenAIDeps();
    vi.spyOn(deps.nango, "getCredentials").mockRejectedValue(new Error("no such key: made-up-key"));
    expect(await uiAction("saveConnection", { defaultModel: "gpt-6.2-sol" })).toMatchObject({
      message: "Unable to validate the OpenAI API connection.",
    });
    expect(row.defaultModel).toBe("");
  });
});

describe("a save while another person changes the connection", () => {
  beforeEach(() => {
    row = { projectId: "proj_1", defaultModel: "" };
  });

  it.each([
    ["saves another key", "saveConnection", { apiKey: "other-made-up-key" }],
    ["saves another project", "saveConnection", { projectId: "proj_2" }],
    ["saves another organization", "saveConnection", { organizationId: "org_2" }],
    ["disconnects", "clearConnection", {}],
  ] as const)("is refused, and overwrites nothing, when that person %s", async (_case, action, input) => {
    for (const fields of [{ defaultModel: "gpt-5.5" }, { apiKey: "third-made-up-key", defaultModel: "gpt-5.5" }]) {
      row = { projectId: "proj_1", defaultModel: "" };
      serviceKey = "made-up-key";
      const { result, changed, changedKey } = await saveDuring(fields, action, input);
      expect(result).toMatchObject({ banner: "error", message: expect.stringContaining("changed or disconnected meanwhile") });
      expect(row).toEqual(changed);
      expect(serviceKey).toBe(changedKey);
    }
  });

  it("is refused when another process writes the settings while the saved key is looked up", async () => {
    const { updateOpenAIConnection } = await import("../connection-store");
    const deps = (await import("../index")).getOpenAIDeps();
    vi.spyOn(deps.nango, "isConfigured").mockImplementation(() => {
      if (listReads.length > 0) updateOpenAIConnection({ projectId: "proj_2" });
      return true;
    });
    expect(await uiAction("saveConnection", { defaultModel: "gpt-5.5" })).toMatchObject({ banner: "error" });
    expect(row).toMatchObject({ projectId: "proj_2", defaultModel: "" });
  });

  it.each([null, "made-up-service-key"])("is refused when the key is replaced in the connection service itself, which the stored row does not show (cached: %s)", async (cached) => {
    cachedServiceKey = cached;
    row = { projectId: "proj_1", defaultModel: "" };
    serviceKey = "made-up-service-key";
    const { opened, open } = gate();
    listGate = opened;
    const saved = uiAction("saveConnection", { defaultModel: "gpt-5.5" });
    await vi.waitFor(() => expect(listReads).toHaveLength(1));
    serviceKey = "other-made-up-key";
    open();
    expect(await saved).toMatchObject({ banner: "error", message: expect.stringContaining("changed or disconnected meanwhile") });
    expect(row).toEqual({ projectId: "proj_1", defaultModel: "" });
  });

  it("passes without a new key when the other person made the same connection", async () => {
    const same = { projectId: "proj_2" };
    const { result } = await saveDuring({ ...same, defaultModel: "gpt-5.5" }, "saveConnection", same);
    expect(result).toEqual({ banner: "saved" });
    expect(row).toMatchObject({ projectId: same.projectId, defaultModel: "gpt-5.5" });
  });

  it("reads the list for the project and the organization it keeps", async () => {
    row = { projectId: "proj_1", organizationId: "org_1", defaultModel: "" };
    await uiAction("saveConnection", {});
    // The same connection, so the default of its calls needs no read of its own.
    await defaultModel();
    expect(listReads).toHaveLength(1);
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

  it("is an answer that failed, or whose stream ended without saying so, as well", async () => {
    const error = { code: "server_error", message: "made-up" };
    const item = message("half");
    const failed = response([item], { status: "failed", error });
    const adapter = (await createAdapter())!;
    answer = () => json(failed);
    expect(await adapter.generate({ system: "s", prompt: "u" })).toMatchObject({
      status: "failed",
      incompleteReason: "server_error",
    });
    for (const [last, reason] of [
      [{ type: "response.failed", response: failed }, "server_error"],
      [{ type: "response.in_progress", response: response([], { status: "in_progress" }) }, "in_progress"],
    ] as const) {
      answer = () => stream(last, item);
      const heard = listeners();
      await adapter.stream({ system: "s", messages: [], ...heard });
      expect(heard.onTextDelta.mock.calls).toEqual([["half"]]);
      expect(heard.onError.mock.calls.map(([told]) => told.message)).toEqual([expect.stringContaining(`(${reason})`)]);
    }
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
    serviceKey = "made-up-key\nsecond line";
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
    row = { defaultModel: "" };
    expect(await uiAction("saveConnection", {})).toEqual({ banner: "error", error: unchecked, message: unchecked });
  });

  /** Every method of the adapter that asks OpenAI for something, and how a caller hears its error. */
  type Exit = (adapter: LlmProviderAdapter) => Promise<unknown>;
  const thrown = (call: (adapter: LlmProviderAdapter) => Promise<unknown>): Exit => (adapter) =>
    call(adapter).then(() => null, (error) => error);
  const requestsOf = [{ customId: "r", messages: [{ role: "user" as const, content: "u" }] }];
  const heardBy = async (adapter: LlmProviderAdapter) => {
    const heard = listeners();
    await adapter.stream({ system: "s", messages: [], ...heard });
    return heard.onError.mock.calls[0]?.[0];
  };
  const exits: Record<string, Exit> = {
    generate: thrown((a) => a.generate({ system: "s", prompt: "u" })),
    generateWithFileInput: thrown((a) => a.generateWithFileInput!({ system: "s", prompt: "u", fileId: "f" })),
    stream: heardBy,
    uploadFile: thrown((a) => a.uploadFile!({ content: Buffer.from("x"), filename: "f.txt", mimeType: "text/plain" })),
    listModels: thrown((a) => a.listModels!()),
    submitBatch: thrown((a) => a.submitBatch!({ requests: [{ customId: "r", body: {} }] })),
    retrieveBatch: thrown((a) => a.retrieveBatch!("b")),
    downloadBatchResults: thrown((a) => a.downloadBatchResults!("f")),
    cancelBatch: thrown((a) => a.cancelBatch!("b")),
    "batchV2.submit": thrown((a) => a.batchV2!.submit({ requests: requestsOf })),
    "batchV2.retrieve": thrown((a) => a.batchV2!.retrieve("b")),
    "batchV2.download": thrown((a) => a.batchV2!.download("b")),
    "batchV2.cancel": thrown((a) => a.batchV2!.cancel!("b")),
  };

  it("has a test for every method through which it can leave the adapter", async () => {
    const adapter = (await createAdapter())!;
    const methods = [
      ...Object.entries(adapter).filter(([, member]) => typeof member === "function").map(([name]) => name),
      ...Object.entries(adapter.batchV2!).filter(([, member]) => typeof member === "function").map(([name]) => `batchV2.${name}`),
    ];
    // `deleteFile` tells no error to anybody.
    expect(methods.filter((name) => name !== "deleteFile").sort()).toEqual(Object.keys(exits).sort());
  });

  it.each(Object.keys(exits))("does not show the key when %s fails", async (name) => {
    const server = vi.spyOn(console, "error").mockImplementation(() => {});
    row = { defaultModel: "gpt-5.5", loggingEnabled: true };
    answer = () => json({ error: { message: "Incorrect API key provided: made-up-key" } }, 401);
    listed = () => json({ error: { message: "Incorrect API key provided: made-up-key" } }, 401);
    const error = await exits[name]((await createAdapter())!);
    expect(error).toMatchObject({ status: 401 });
    const text = inspect([error, capture.mock.calls, server.mock.calls, vi.mocked(console.warn).mock.calls], { depth: 9, showHidden: true });
    expect(text).not.toContain("made-up-key");
  });

  it("does not show the key when only the end of a stream fails, or an event of it says so", async () => {
    const server = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ResponseStream } = await import("openai/lib/responses/ResponseStream");
    const failed = () => Object.assign(new Error("refused: made-up-key"), { status: 401 });
    const end = vi.spyOn(ResponseStream.prototype, "finalResponse").mockImplementation(() => Promise.reject(failed()));
    const item = message("half");
    answer = () => stream({ type: "response.completed", response: response([item]) }, item);
    const adapter = (await createAdapter())!;
    const atEnd = await heardBy(adapter);
    expect(atEnd).toMatchObject({ status: 401, message: "refused: [API key]" });
    end.mockRestore();
    const event = { type: "error", message: "refused: made-up-key", code: null, param: null };
    // OpenAI's client throws a named error event, and passes an unnamed one on.
    let before = "event: error\n";
    answer = () =>
      new Response(`${before}data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
    const inEvent = await heardBy(adapter);
    expect(inEvent).toBeInstanceOf(Error);
    const created = { type: "response.created", response: response([], { status: "in_progress" }) };
    before = `data: ${JSON.stringify(created)}\n\n`;
    const passedOn = await heardBy(adapter);
    expect(passedOn).toMatchObject({ message: "refused: [API key]" });
    expect(inspect([atEnd, inEvent, passedOn, server.mock.calls], { depth: 9, showHidden: true })).not.toContain("made-up-key");
    expect(server).toHaveBeenCalled();
  });

  it("does not show the key in the state and the rows of a batch", async () => {
    const failed = { id: "b", status: "failed", input_file_id: "i", errors: { data: [{ message: "refused: made-up-key" }] } };
    answer = () => json(failed);
    const adapter = (await createAdapter())!;
    expect(await adapter.retrieveBatch!("b")).toMatchObject({ errorMessage: "refused: [API key]" });
    expect(await adapter.batchV2!.retrieve("b")).toMatchObject({ errorMessage: "refused: [API key]" });
    const error = await adapter.batchV2!.download("b").catch((caught) => caught);
    expect(error).toMatchObject({ code: "batch_failed", reason: "refused: [API key]" });
    expect(inspect(error, { showHidden: true })).not.toContain("made-up-key");
  });

  it.each([
    ["that quotes it", "made-up-key", 1],
    ["about a key that cannot be sent", "made-up-key\nsecond line", 0],
  ])("%s leaves the key out of the request log, the server's log and the error itself", async (_case, apiKey, sent) => {
    const server = vi.spyOn(console, "error").mockImplementation(() => {});
    serviceKey = apiKey;
    row = { defaultModel: "gpt-5.5", loggingEnabled: true };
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
  // A stored key with blanks around it, quoted with and without them.
  expect(withoutKey("made-up-key, made-up-key  .", "made-up-key  ")).toBe("[API key], [API key]  .");
  expect(withoutKey("a b", " ")).toBe("a b");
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
