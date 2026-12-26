import { afterEach, expect, it, vi } from "vitest";
import {
  clearOpenAIConnection,
  readOpenAIConnection,
  updateOpenAIConnection,
  updateOpenAILoggingEnabled,
} from "../connection-store";
import { _resetOpenAIDepsForTests } from "../deps";
import { getConfiguredOpenAIConnection, isOpenAIConnectionReady } from "../index";
import { makeOpenAIConnectionActions } from "../actions-core";
import { register } from "../register";

vi.mock("next/navigation", () => ({
  redirect(url: string) {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

function activate(development = false, nango: object = { isNangoConfigured: () => false, getPrimarySavedNangoConnection: () => null }) {
  const notify = vi.fn(async () => {});
  const capture = vi.fn(async () => {});
  const rows = new Map<string, unknown>();
  const write = vi.fn((id: string, value: unknown) => { rows.set(id, value); });
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: (id: string, fallback: unknown) => rows.get(id) ?? fallback,
      write,
    },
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
  return { rows, write, notify, capture, save, clear, surface };
}

afterEach(() => {
  // Some tests leave a service call pending forever.
  Reflect.deleteProperty(globalThis, Symbol.for("@cinatra-ai/openai-connector:connection-changes"));
  _resetOpenAIDepsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const newKey = "sk-rotationMarker-secretSuffix";

const old = { apiKey: "old-key", projectId: "old-project", organizationId: "old-org" };
const fresh = { apiKey: newKey, projectId: "new-project", organizationId: "new-org" };
const unreadable = "The saved OpenAI key could not be read.";
const unconfirmed = "The connection service did not confirm the key. OpenAI is disconnected. Save the key again.";
const removalError = "The OpenAI connection could not be removed. Try again.";
const warning = "OpenAI is disconnected here. The copy of the key at the connection service may still exist.";
const failure = (message: string) => ({ banner: "error", error: message, message });
const secret = new Error("service text " + newKey);

function gate() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

function rotation(id = "workspace", observe = (_step: string) => {}) {
  const connections = new Map([[id, old.apiKey]]);
  type Pointer = { providerConfigKey: string; connectionId: string };
  let pointer: Pointer | null = { providerConfigKey: "cinatra-openai", connectionId: id };
  const drop = vi.fn(async (_provider: string, id: string) => {
    connections.delete(id);
    observe("delete");
  });
  const nango = {
    isNangoConfigured: vi.fn(() => true),
    providerConfigKeys: { openai: pointer.providerConfigKey },
    connectionIds: { openai: "workspace" },
    getPrimarySavedNangoConnection: vi.fn(() => pointer),
    getNangoCredentials: vi.fn(async (_provider?: string, id = pointer?.connectionId, opts?: { forceRefresh?: boolean }): Promise<{ apiKey: string | undefined } | null> => {
      if (opts?.forceRefresh) observe("readback");
      const apiKey = connections.get(id ?? "");
      return apiKey ? { apiKey } : null;
    }),
    ensureNangoIntegration: vi.fn(async () => {
      observe("ensure");
      return {};
    }),
    importNangoConnection: vi.fn(async (input: { connectionId: string; credentials: { apiKey: string } }) => {
      connections.set(input.connectionId, input.credentials.apiKey);
      observe("import");
    }),
    saveNangoConnectionRecord: vi.fn(async (_key: string, record: Pointer) => {
      observe("before publish");
      pointer = record;
      observe("publish");
    }),
    deleteNangoConnectionStrict: drop,
    clearNangoConnectionRecords: vi.fn(async () => { pointer = null; }),
  };
  const host = activate(false, nango);
  host.write.mockImplementation((name, value) => {
    host.rows.set(name, value);
    observe("write");
  });
  const oldRow = {
    projectId: old.projectId, organizationId: old.organizationId, defaultModel: "old-model",
    availableModels: ["old-model"], lastValidatedAt: "then", serviceTier: "flex",
  };
  host.rows.set("openai", oldRow);
  vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: "gpt-6.3-astra" }] }));
  const save = (apiKey = newKey, projectId = "new-project") => host.save({ apiKey, projectId, organizationId: fresh.organizationId });
  return { ...host, save, nango, connections, oldRow, pointer: () => pointer };
}

it("clears credentials and validation while keeping preferences", () => {
  const { rows } = activate();
  const preferences = {
    defaultModel: "chosen", serviceTier: "priority", loggingEnabled: true, promptCachingEnabled: false,
  } as const;
  updateOpenAIConnection({
    ...preferences, projectId: "p", organizationId: "o", availableModels: ["chosen"],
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
  const { rows } = activate();
  rows.set("openai", {
    apiKey: "fake", serviceTier: "other", loggingEnabled: "true", promptCachingEnabled: 1,
    availableModels: ["model", 1], defaultModel: 5, projectId: [], organizationId: {}, lastValidatedAt: true,
  });
  expect(readOpenAIConnection()).toEqual({
    serviceTier: "default", loggingEnabled: false, promptCachingEnabled: false, availableModels: [],
  });
  updateOpenAIConnection({});
  expect(rows.get("openai")).not.toHaveProperty("apiKey");
});

it("changes only logging and warns when enabling it", () => {
  const { rows } = activate();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const prior = { projectId: "private", lastValidatedAt: "then" };
  rows.set("openai", prior);
  updateOpenAILoggingEnabled(true);
  expect(rows.get("openai")).toStrictEqual({ ...prior, loggingEnabled: true });
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/full request and response bodies.*local log file/i));
  expect(warn.mock.calls.flat().join(" ")).not.toMatch(/sealed|private/);
  updateOpenAILoggingEnabled(false);
  expect(rows.get("openai")).toStrictEqual({ ...prior, loggingEnabled: false });
  expect(warn).toHaveBeenCalledTimes(1);
});

it("ignores an old sealed key and drops it and its mark on the next write", async () => {
  const { rows, nango, oldRow } = rotation();
  rows.set("openai", { ...oldRow, apiKey: { ciphertext: "sealed", iv: "iv" }, copyId: "old" });
  await nango.clearNangoConnectionRecords();
  expect(await getConfiguredOpenAIConnection()).toBeNull();
  expect(nango.getNangoCredentials).not.toHaveBeenCalled();
  expect(isOpenAIConnectionReady({ ...old, lastValidatedAt: "then" })).toBe(false);
  expect(readOpenAIConnection()).not.toHaveProperty("apiKey");
  updateOpenAILoggingEnabled(false);
  expect(rows.get("openai")).toEqual({ ...oldRow, loggingEnabled: false });
});

it("uses the supplied key with just its own scope, without reading the service", async () => {
  const { nango } = rotation();
  expect(await getConfiguredOpenAIConnection(fresh)).toMatchObject(fresh);
  expect(await getConfiguredOpenAIConnection({ apiKey: newKey })).toMatchObject({
    apiKey: newKey, projectId: undefined, organizationId: undefined,
  });
  expect(nango.getPrimarySavedNangoConnection).not.toHaveBeenCalled();
  expect(nango.getNangoCredentials).not.toHaveBeenCalled();
});

it.each(["missing", "reject", "timeout"])("reports a dialog key that cannot be read (%s)", async mode => {
  vi.useFakeTimers();
  const { nango, connections } = rotation("dialog");
  connections.set("workspace", "other-key");
  expect(isOpenAIConnectionReady({})).toBe(false);
  expect(isOpenAIConnectionReady({ lastValidatedAt: "then" })).toBe(true);
  if (mode === "missing") connections.delete("dialog");
  if (mode === "reject") nango.getNangoCredentials.mockRejectedValueOnce(secret);
  if (mode === "timeout") nango.getNangoCredentials.mockReturnValueOnce(new Promise(() => {}));
  const result = expect(getConfiguredOpenAIConnection()).rejects.toThrow(unreadable);
  await vi.advanceTimersByTimeAsync(5_000);
  await result;
  expect(nango.getNangoCredentials).toHaveBeenCalledWith("cinatra-openai", "dialog", undefined);
});

it("stops after three reads across changing dialog pointers", async () => {
  const { nango } = rotation();
  let id = 0;
  nango.getPrimarySavedNangoConnection.mockImplementation(() => ({
    providerConfigKey: "p", connectionId: String(++id),
  }));
  await expect(getConfiguredOpenAIConnection()).rejects.toThrow(unreadable);
  expect(nango.getNangoCredentials).toHaveBeenCalledTimes(3);
});

it("leaves setup untouched without the connection service", async () => {
  const { save, write, notify } = activate();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await save(fresh)).toEqual(failure(
    "Configure the connection service first so OpenAI API requests can authenticate.",
  ));
  const form = new FormData();
  form.set("redirectTo", "/setup/ai");
  form.set("apiKey", newKey);
  await expect(makeOpenAIConnectionActions(async () => {}).saveConnection(form)).rejects.toMatchObject({
    digest: expect.stringContaining("/setup/ai?error=Configure%20the%20connection%20service"),
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it("validates before any change", async () => {
  const { save, nango, write } = rotation();
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 401 }));
  expect(await save()).toMatchObject({ banner: "error" });
  expect(nango.ensureNangoIntegration).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(await getConfiguredOpenAIConnection()).toMatchObject(old);
});

it.each(["workspace", "dialog"])("reads a whole connection at every step of replacing %s", async id => {
  const reads: Array<[string, ReturnType<typeof getConfiguredOpenAIConnection>]> = [];
  const { save, rows, surface, nango } = rotation(id, step => reads.push([step, getConfiguredOpenAIConnection()]));
  expect(await save()).toEqual({ banner: "saved" });
  expect(reads.map(([step]) => step)).toEqual(["ensure", "import", "readback", "write", "before publish", "publish"]);
  for (const [step, read] of reads) {
    const value = await read;
    expect(value, step).toMatchObject(value?.apiKey === old.apiKey ? old : fresh);
  }
  expect(nango.getNangoCredentials).toHaveBeenCalledWith("cinatra-openai", "workspace", { forceRefresh: true });
  expect(await surface.getConfiguredAPIKey()).toBe(newKey);
  expect(rows.get("openai")).not.toHaveProperty("apiKey");
  expect(rows.get("openai")).not.toHaveProperty("copyId");
});

it("restarts a read that crossed a replacement under the same id", async () => {
  const { save, nango, connections } = rotation();
  const wait = gate();
  nango.getNangoCredentials.mockImplementationOnce(async () => {
    await wait.pending;
    return { apiKey: connections.get("workspace") };
  });
  const read = getConfiguredOpenAIConnection();
  expect(await save()).toEqual({ banner: "saved" });
  wait.release();
  expect(await read).toMatchObject(fresh);
});

it.each(["ensure", "import"])("keeps the previous connection when %s rejects", async step => {
  const { save, nango, write, notify, capture } = rotation();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  if (step === "ensure") nango.ensureNangoIntegration.mockRejectedValueOnce(secret);
  else nango.importNangoConnection.mockRejectedValueOnce(secret);
  expect(await save()).toEqual(failure("The connection service did not take the key. Nothing was changed."));
  expect(write).not.toHaveBeenCalled();
  expect(await getConfiguredOpenAIConnection()).toMatchObject(old);
  for (const sink of [warn, notify, capture, nango.deleteNangoConnectionStrict]) expect(sink).not.toHaveBeenCalled();
});

it.each(["wrong", "missing", "reject", "publish"])("disconnects on failed confirmation (%s)", async step => {
  const { save, nango, connections, pointer, write } = rotation("dialog");
  if (step === "publish") nango.saveNangoConnectionRecord.mockRejectedValueOnce(secret);
  else if (step === "reject") nango.getNangoCredentials.mockRejectedValueOnce(secret);
  else nango.getNangoCredentials.mockResolvedValueOnce(step === "wrong" ? { apiKey: old.apiKey } : null);
  expect(await save()).toEqual(failure(unconfirmed));
  expect(write).toHaveBeenCalledTimes(step === "publish" ? 1 : 0);
  expect(pointer()).toBeNull();
  expect(connections.has("workspace")).toBe(false);
  expect(await getConfiguredOpenAIConnection()).toBeNull();
});

it("disconnects a dialog connection if the new project cannot be saved", async () => {
  const { save, write, connections, pointer, rows, oldRow } = rotation("dialog");
  write.mockImplementationOnce(() => { throw secret; });
  expect(await save()).toEqual(failure("The OpenAI settings could not be saved. OpenAI is disconnected. Save the key again."));
  expect(rows.get("openai")).toEqual(oldRow);
  expect(pointer()).toBeNull();
  expect(connections.has("workspace")).toBe(false);
  expect(await getConfiguredOpenAIConnection()).toBeNull();
});

it("keeps the connection if a settings-only write fails", async () => {
  const { save, write, nango } = rotation();
  write.mockImplementationOnce(() => { throw secret; });
  expect(await save("")).toEqual({ banner: "error", error: "Unable to save the OpenAI settings." });
  expect(nango.importNangoConnection).not.toHaveBeenCalled();
  expect(nango.clearNangoConnectionRecords).not.toHaveBeenCalled();
  expect(await getConfiguredOpenAIConnection()).toMatchObject(old);
});

function delayStep(step: string, nango: ReturnType<typeof rotation>["nango"]) {
  const wait = gate();
  const entered = gate();
  const delay = () => {
    entered.release();
    return wait.pending;
  };
  const publish = nango.saveNangoConnectionRecord.getMockImplementation()!;
  const put = nango.importNangoConnection.getMockImplementation()!;
  const drop = nango.deleteNangoConnectionStrict.getMockImplementation()!;
  if (step === "ensure") nango.ensureNangoIntegration.mockImplementationOnce(async () => {
    await delay();
    return {};
  });
  if (step === "import") nango.importNangoConnection.mockImplementationOnce(async input => {
    await delay();
    await put(input);
  });
  if (step === "readback") nango.getNangoCredentials.mockImplementationOnce(async () => {
    await delay();
    return { apiKey: newKey };
  });
  if (step === "publish") nango.saveNangoConnectionRecord.mockImplementationOnce(async (name, record) => {
    await delay();
    await publish(name, record);
  });
  if (step === "delete") nango.deleteNangoConnectionStrict.mockImplementationOnce(async (name, id) => {
    await delay();
    await drop(name, id);
  });
  return { entered: entered.pending, release: wait.release };
}

it("stops after a late ensure and cleans up before releasing the queue", async () => {
  vi.useFakeTimers();
  const { save, nango, connections, pointer } = rotation();
  const wait = delayStep("ensure", nango);
  const saved = save();
  await wait.entered;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await saved).toEqual(failure(unconfirmed));
  wait.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(nango.importNangoConnection).not.toHaveBeenCalled();
  expect(connections.size).toBe(0);
  expect(pointer()).toBeNull();
});

for (const step of ["import", "readback", "publish"]) {
  it.each(["late", "never"])("bounds " + step + " that answers %s and owns cleanup until it ends", async mode => {
    vi.useFakeTimers();
    const { save, nango, connections, pointer, write } = rotation();
    const wait = delayStep(step, nango);
    const saved = save();
    await wait.entered;
    const read = expect(getConfiguredOpenAIConnection()).rejects.toThrow(unreadable);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await saved).toEqual(failure(unconfirmed));
    await read;
    expect(nango.deleteNangoConnectionStrict).not.toHaveBeenCalled();
    const next = save("third");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await next).toEqual(failure("Another change to the OpenAI connection is still running. Nothing was changed. Try again."));
    if (mode === "never") return;
    wait.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(pointer()).toBeNull();
    expect(connections.size).toBe(0);
    expect(nango.importNangoConnection).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(step === "publish" ? 1 : 0);
    if (step === "import") expect(nango.getNangoCredentials).not.toHaveBeenCalled();
  });
}

it.each(["import", "publish"])("disconnect wins during %s", async step => {
  const { save, clear, nango, pointer, connections } = rotation("dialog");
  const wait = delayStep(step, nango);
  const saved = save();
  await wait.entered;
  const cleared = clear({});
  await vi.waitFor(() => expect(pointer()).toBeNull());
  wait.release();
  expect(await saved).toEqual(failure("The OpenAI connection was removed meanwhile. Nothing was saved."));
  expect(await cleared).toEqual({ banner: "cleared" });
  expect(pointer()).toBeNull();
  expect(connections.size).toBe(0);
});

it("deletes both ids even when the row cannot be cleared", async () => {
  const { clear, connections, write, pointer } = rotation("dialog");
  connections.set("workspace", "leftover");
  write.mockImplementationOnce(() => { throw secret; });
  expect(await clear({})).toEqual(failure(removalError));
  expect(pointer()).toBeNull();
  expect(connections.size).toBe(0);
});

it.each(["reject", "timeout"])("stops at a failed local disconnect (%s)", async mode => {
  vi.useFakeTimers();
  const { nango, clear, write } = rotation();
  if (mode === "reject") nango.clearNangoConnectionRecords.mockRejectedValueOnce(secret);
  else nango.clearNangoConnectionRecords.mockReturnValueOnce(new Promise(() => {}));
  const cleared = clear({});
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await cleared).toEqual(failure(removalError));
  expect(write).not.toHaveBeenCalled();
  expect(nango.deleteNangoConnectionStrict).not.toHaveBeenCalled();
});

it.each(["late", "reject", "never"])("disconnects locally first when deletion answers %s", async mode => {
  vi.useFakeTimers();
  const { clear, save, nango, pointer } = rotation();
  if (mode === "reject") nango.deleteNangoConnectionStrict.mockRejectedValueOnce(secret);
  const wait = mode === "reject" ? null : delayStep("delete", nango);
  const cleared = clear({});
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await cleared).toEqual(failure(warning));
  expect(pointer()).toBeNull();
  expect(readOpenAIConnection()?.lastValidatedAt).toBeUndefined();
  if (mode !== "late") return;
  const saved = save();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(nango.importNangoConnection).not.toHaveBeenCalled();
  wait!.release();
  expect(await saved).toEqual({ banner: "saved" });
  expect(await getConfiguredOpenAIConnection()).toMatchObject(fresh);
});

it("skips deletion without a pointer or a configured service", async () => {
  const { nango, clear } = rotation();
  await nango.clearNangoConnectionRecords();
  nango.isNangoConfigured.mockReturnValue(false);
  expect(await clear({})).toEqual({ banner: "cleared" });
  expect(nango.deleteNangoConnectionStrict).not.toHaveBeenCalled();
});

it.each(["clear", "delete"])("tries both cleanup calls even when %s rejects", async step => {
  const { save, nango } = rotation();
  nango.getNangoCredentials.mockResolvedValueOnce(null);
  if (step === "clear") nango.clearNangoConnectionRecords.mockRejectedValueOnce(secret);
  else nango.deleteNangoConnectionStrict.mockRejectedValueOnce(secret);
  expect(await save()).toEqual(failure(unconfirmed));
  expect(nango.clearNangoConnectionRecords).toHaveBeenCalledOnce();
  expect(nango.deleteNangoConnectionStrict).toHaveBeenCalledWith("cinatra-openai", "workspace");
});
