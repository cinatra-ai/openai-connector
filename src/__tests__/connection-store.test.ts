import { afterEach, expect, it, vi, onTestFinished } from "vitest";
import {
  clearOpenAIConnection,
  readOpenAIConnection,
  sealOpenAIKey,
  updateOpenAIConnection,
  updateOpenAILoggingEnabled,
} from "../connection-store";
import { _resetOpenAIDepsForTests } from "../deps";
import * as connector from "../index";
import { register } from "../register";

vi.mock("next/navigation", () => ({
  redirect(url: string) {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

const aad = "@cinatra-ai/openai-connector:apiKey";

function activate(development = false, nango: object = { isNangoConfigured: () => false }) {
  const notify = vi.fn(async () => {});
  const capture = vi.fn(async () => {});
  const rows = new Map<string, unknown>();
  const write = vi.fn((id: string, value: unknown) => { rows.set(id, value); });
  const keys = new Map<string, string>();
  const encryptSecret = vi.fn((key: string, context?: string) => {
    expect(context).toBe(aad);
    const ciphertext = String(keys.size + 1);
    keys.set(ciphertext, key);
    return { ciphertext, iv: "iv" };
  });
  const decryptSecret = vi.fn(({ ciphertext, iv }: { ciphertext: string; iv: string }, context?: string) => {
    const key = keys.get(ciphertext);
    if (!key || context !== aad || iv !== "iv") throw new Error("Cannot decrypt");
    return key;
  });
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: (id: string, fallback: unknown) => rows.get(id) ?? fallback,
      write,
    },
    "@cinatra-ai/host:secrets-codec": { encryptSecret, decryptSecret },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => development },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "@cinatra-ai/host:notifications": { create: notify },
    "nango-system": nango,
  };
  let save!: (input: unknown) => Promise<unknown>;
  let clear!: typeof save;
  let surface!: { getConfiguredAPIKey(): Promise<string | null> };
  register({
    capabilities: {
      resolveProviders: (id: string) => services[id] ? [{ impl: services[id] }] : [],
      registerProvider(id: string, provider: { impl: typeof surface }) {
        if (id === "llm-provider-surface") surface = provider.impl;
      },
    },
    logger: { capture },
    ui: {
      registerAction(action: { id: string; handler: typeof save }) {
        if (action.id === "saveConnection") save = action.handler;
        if (action.id === "clearConnection") clear = action.handler;
      },
    },
  } as never);
  return { rows, write, notify, capture, keys, encryptSecret, decryptSecret, save, clear, surface };
}

afterEach(() => {
  _resetOpenAIDepsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("saves through the registered action and reads the key through the provider", async () => {
  const { save, surface, rows } = activate();
  vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: "gpt-5.5" }] }));
  expect(await save({ apiKey: "fake-key" })).toEqual({ banner: "saved" });
  expect(rows.get("openai")).toMatchObject({ apiKey: { ciphertext: "1", iv: "iv" } });
  expect(JSON.stringify(rows.get("openai"))).not.toContain("fake-key");
  expect(await surface.getConfiguredAPIKey()).toBe("fake-key");
});

const newKey = "sk-rotationMarker-secretSuffix";

function rotation() {
  let serviceKey = "old-key";
  const pointer = { providerConfigKey: "cinatra-openai", connectionId: "workspace" };
  const nango = {
    isNangoConfigured: vi.fn(() => true),
    providerConfigKeys: { openai: pointer.providerConfigKey },
    connectionIds: { openai: pointer.connectionId },
    getPrimarySavedNangoConnection: vi.fn(() => pointer),
    getNangoCredentials: vi.fn(async () => ({ apiKey: serviceKey })),
    ensureNangoIntegration: vi.fn(async () => ({})),
    importNangoConnection: vi.fn(async ({ credentials }: { credentials: { apiKey: string } }) => {
      serviceKey = credentials.apiKey;
    }),
    saveNangoConnectionRecord: vi.fn(async () => {}),
    clearNangoConnectionRecords: vi.fn(async () => {}),
    deleteNangoConnection: vi.fn(async () => { serviceKey = ""; }),
  };
  const host = activate(false, nango);
  host.keys.set("1", serviceKey);
  const oldRow = {
    apiKey: { ciphertext: "1", iv: "iv" }, projectId: "old-project", defaultModel: "old-model",
    availableModels: ["old-model"], lastValidatedAt: "then", serviceTier: "flex",
  };
  host.rows.set("openai", oldRow);
  vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: "gpt-5.5" }] }));
  const save = (apiKey = newKey, projectId = "new-project") => host.save({ apiKey, projectId });
  return { ...host, save, nango, oldBytes: JSON.stringify(oldRow) };
}

async function heldRotation() {
  const host = rotation();
  let signalRead!: () => void;
  let release!: () => void;
  const reading = new Promise<void>(resolve => { signalRead = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  // Hold the read after verification, before the row is written.
  host.nango.saveNangoConnectionRecord.mockImplementationOnce(async () => {
    host.nango.getNangoCredentials.mockImplementationOnce(async () => {
      signalRead();
      await released;
      return { apiKey: newKey };
    });
  });
  const first = host.save();
  await reading;
  return { ...host, first, release };
}

it("refuses a competing rotation and keeps the service key and row together", async () => {
  const { first, release, save, nango } = await heldRotation();
  const second = save("other-key", "other-project");
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  const [a, b] = await Promise.all([first, second]);

  expect(a).toEqual({ banner: "saved" });
  expect(await nango.getNangoCredentials()).toEqual({ apiKey: newKey });
  expect(readOpenAIConnection()).toMatchObject({ apiKey: newKey, projectId: "new-project" });
  expect(b).toMatchObject({ banner: "error", error: expect.stringMatching(/changed meanwhile/) });
});

it("allows the next save after sealing fails", async () => {
  const { save, encryptSecret } = rotation();
  encryptSecret.mockImplementationOnce(() => { throw new Error("Cannot seal"); });
  const [a, b] = await Promise.all([save(), save("other-key", "other-project")]);
  expect(a).toMatchObject({ banner: "error", error: expect.stringMatching(/could not be stored/) });
  expect(b).toEqual({ banner: "saved" });
  expect(readOpenAIConnection()).toMatchObject({ apiKey: "other-key", projectId: "other-project" });
});

it("disconnects after a pending rotation", async () => {
  const { first, release, clear, nango, rows } = await heldRotation();
  const disconnect = clear({});
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  expect(await Promise.all([first, disconnect])).toEqual([{ banner: "saved" }, { banner: "cleared" }]);
  expect(await nango.getNangoCredentials()).toEqual({ apiKey: "" });
  expect(rows.get("openai")).not.toHaveProperty("apiKey");
});

it("drops a timed out save and keeps later changes behind the running save", async () => {
  vi.useFakeTimers();
  try {
    const { first, release, save, clear, write, nango } = await heldRotation();
    // The same key and project would pass the replacement check even after the first save.
    let outcome: unknown;
    const second = save().then(result => { outcome = result; });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(29_999);
    const beforeLimit = outcome;
    await vi.advanceTimersByTimeAsync(2);
    const afterLimit = outcome;
    const disconnect = clear({});
    await vi.advanceTimersByTimeAsync(0);
    const writesWhileHeld = write.mock.calls.length;
    release();
    const [a, , c] = await Promise.all([first, second, disconnect]);

    expect(a).toEqual({ banner: "saved" });
    expect(beforeLimit).toBeUndefined();
    expect(afterLimit).toMatchObject({
      banner: "error",
      error: "Another change to the OpenAI connection is still running. Nothing was changed. Try again.",
    });
    expect(c).toEqual({ banner: "cleared" });
    expect(writesWhileHeld).toBe(0);
    expect(write).toHaveBeenCalledTimes(2);
    expect(nango.importNangoConnection).toHaveBeenCalledTimes(1);
    expect(readOpenAIConnection()?.apiKey).toBeUndefined();
    expect(await save()).toEqual({ banner: "saved" });
  } finally {
    vi.useRealTimers();
  }
});

it("refuses a rotation before contacting the service if sealing fails", async () => {
  const { save, rows, write, oldBytes, encryptSecret, nango, notify, capture } = rotation();
  const logs = (["debug", "log", "info", "warn", "error"] as const).map(method =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  encryptSecret.mockImplementationOnce(key => { throw new Error(`Cannot seal ${key}`); });

  const result = await save();
  expect(encryptSecret).toHaveBeenCalledWith(newKey, aad);
  expect(result).toMatchObject({ banner: "error", error: expect.stringMatching(/could not be stored.*nothing was changed/i) });
  const output = [result, ...[...logs, capture, notify].flatMap(spy => spy.mock.calls.flat())];
  expect(JSON.stringify(output, (_, value) => value instanceof Error ? value.message : value))
    .not.toMatch(/sk-|rotationMarker|secretSuffix/);
  expect(notify).not.toHaveBeenCalled();
  for (const member of Object.values(nango)) {
    if (typeof member === "function") expect(member).not.toHaveBeenCalled();
  }
  expect(write).not.toHaveBeenCalled();
  expect(JSON.stringify(rows.get("openai"))).toBe(oldBytes);
});

it("seals once before import and writes that seal on rotation", async () => {
  const { save, rows, encryptSecret, nango } = rotation();
  expect(await save()).toEqual({ banner: "saved" });
  expect(encryptSecret).toHaveBeenCalledTimes(1);
  expect(encryptSecret).toHaveBeenCalledWith(newKey, aad);
  expect(nango.importNangoConnection).toHaveBeenCalledTimes(1);
  expect(encryptSecret.mock.invocationCallOrder[0]).toBeLessThan(nango.importNangoConnection.mock.invocationCallOrder[0]);
  expect(rows.get("openai")).toMatchObject({ apiKey: encryptSecret.mock.results[0].value, projectId: "new-project" });
  expect(await nango.getNangoCredentials()).toEqual({ apiKey: newKey });
  expect(nango.saveNangoConnectionRecord).toHaveBeenCalledTimes(1);
});

it("keeps the stored seal when the submitted key is blank", async () => {
  const { save, rows, keys, encryptSecret } = activate();
  keys.set("1", "old-key");
  rows.set("openai", { apiKey: { ciphertext: "1", iv: "iv" } });
  vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: "gpt-5.5" }] }));
  expect(await save({ apiKey: "" })).toEqual({ banner: "saved" });
  expect(encryptSecret).not.toHaveBeenCalled();
  expect(rows.get("openai")).toMatchObject({ apiKey: { ciphertext: "1", iv: "iv" } });
});

it.each([
  { readable: true, input: { sealedApiKey: undefined } },
  { readable: false, input: { sealedApiKey: undefined } },
  { readable: true, input: {} },
])("keeps the seal untouched with %j", ({ readable, input }) => {
  const { rows, keys, encryptSecret, decryptSecret } = activate();
  updateOpenAIConnection({ sealedApiKey: sealOpenAIKey("fake"), defaultModel: "old" });
  if (!readable) keys.clear();
  const prior = rows.get("openai");
  if (!prior || typeof prior !== "object") throw new Error("Missing row");
  rows.set("openai", { ...prior, projectId: "fresh", lastValidatedAt: "old" });
  updateOpenAIConnection({ ...input, defaultModel: "", projectId: undefined });
  expect(decryptSecret).not.toHaveBeenCalled();
  expect(encryptSecret).toHaveBeenCalledTimes(1);
  expect(rows.get("openai")).toStrictEqual({
    ...prior, projectId: "fresh", defaultModel: "", lastValidatedAt: expect.stringMatching(/^\d{4}-/),
  });
  const connection = readOpenAIConnection();
  expect(connection?.defaultModel).toBe("");
  expect(connection?.apiKey).toBe(readable ? "fake" : undefined);
  if (!readable) expect(connection).not.toHaveProperty("apiKey");
});

it("clears credentials and validation while keeping preferences", () => {
  const { rows } = activate();
  const preferences = {
    defaultModel: "chosen", serviceTier: "priority", loggingEnabled: true, promptCachingEnabled: false,
  } as const;
  updateOpenAIConnection({
    ...preferences, sealedApiKey: sealOpenAIKey("fake"), projectId: "p", organizationId: "o", availableModels: ["chosen"],
  });
  expect(readOpenAIConnection()).toMatchObject({ projectId: "p", organizationId: "o", availableModels: ["chosen"] });
  clearOpenAIConnection();
  expect(rows.get("openai")).toStrictEqual({ ...preferences, availableModels: [] });
});

it.each([true, false])("applies defaults only on read in development mode %s", (development) => {
  const { rows } = activate(development);
  expect(readOpenAIConnection()).toBeNull();
  updateOpenAIConnection({});
  expect(rows.get("openai")).toStrictEqual({ lastValidatedAt: expect.any(String) });
  expect(readOpenAIConnection()).toMatchObject({
    serviceTier: development ? "flex" : "default",
    promptCachingEnabled: development, loggingEnabled: false, availableModels: [],
  });
  expect(readOpenAIConnection()?.defaultModel).toBeUndefined();
});

it("ignores plaintext keys and invalid settings", () => {
  const { rows, decryptSecret } = activate();
  rows.set("openai", {
    apiKey: "fake", serviceTier: "other", loggingEnabled: "true", promptCachingEnabled: 1,
    availableModels: ["model", 1], defaultModel: 5, projectId: [], organizationId: {}, lastValidatedAt: true,
  });
  expect(readOpenAIConnection()).toEqual({
    serviceTier: "default", loggingEnabled: false, promptCachingEnabled: false, availableModels: [],
  });
  expect(decryptSecret).not.toHaveBeenCalled();
  updateOpenAIConnection({});
  expect(rows.get("openai")).not.toHaveProperty("apiKey");
});

it("changes only logging and warns when enabling it", () => {
  const { rows } = activate();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const prior = { projectId: "private", lastValidatedAt: "then", apiKey: { ciphertext: "sealed", iv: "iv" } };
  rows.set("openai", prior);
  updateOpenAILoggingEnabled(true);
  expect(rows.get("openai")).toStrictEqual({ ...prior, loggingEnabled: true });
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/full request and response bodies.*local log file/i));
  expect(warn.mock.calls.flat().join(" ")).not.toMatch(/sealed|private/);
  updateOpenAILoggingEnabled(false);
  expect(rows.get("openai")).toStrictEqual({ ...prior, loggingEnabled: false });
  expect(warn).toHaveBeenCalledTimes(1);
});

it("rejects a plain key at the write boundary", () => {
  const { write } = activate();
  // @ts-expect-error A plain key is invalid even for an untyped caller.
  expect(() => updateOpenAIConnection({ sealedApiKey: "fake" })).toThrow("Expected a sealed OpenAI key");
  expect(write).not.toHaveBeenCalled();
});

it("propagates sealing failure without writing anything", () => {
  const { encryptSecret, write } = activate();
  encryptSecret.mockImplementationOnce(() => { throw new Error("missing instance key"); });
  expect(() => updateOpenAIConnection({ sealedApiKey: sealOpenAIKey("fake") })).toThrow("missing instance key");
  expect(write).not.toHaveBeenCalled();
});

const SETTINGS = {
  projectId: "proj_made-up", organizationId: "org-made-up", defaultModel: "made-up-model", serviceTier: "priority",
  loggingEnabled: true, promptCachingEnabled: true, availableModels: ["made-up-model"],
};

it.each([
  ["the key can be read", (_host: ReturnType<typeof activate>) => {}],
  ["the key cannot be read", (host: ReturnType<typeof activate>) => host.keys.clear()],
  ["no key is stored", (host: ReturnType<typeof activate>) => {
    const { apiKey: _apiKey, ...row } = host.rows.get("openai") as Record<string, unknown>;
    host.rows.set("openai", row);
  }],
])("states the stored settings, and nothing of the key, when %s", (_name, change) => {
  const host = activate();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-02T03:04:05.000Z") });
  onTestFinished(() => { vi.useRealTimers(); });
  updateOpenAIConnection({ ...SETTINGS, serviceTier: "priority", sealedApiKey: sealOpenAIKey("a made-up key") });
  vi.setSystemTime(new Date("2026-02-03T04:05:06.000Z"));
  change(host);

  expect(connector.readStoredOpenAISettings()).toEqual({ ...SETTINGS, lastValidatedAt: "2026-01-02T03:04:05.000Z" });
  expect(host.decryptSecret).not.toHaveBeenCalled();
});

it("states no settings when none are stored", () => {
  activate();
  expect(connector.readStoredOpenAISettings()).toBeNull();
});
