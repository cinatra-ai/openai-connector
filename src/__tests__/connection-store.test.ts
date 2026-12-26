import { afterEach, expect, it, vi } from "vitest";
import {
  clearOpenAIConnection,
  readOpenAIConnection,
  sealOpenAIKey,
  updateOpenAIConnection,
  updateOpenAILoggingEnabled,
} from "../connection-store";
import { _resetOpenAIDepsForTests } from "../deps";
import { getConfiguredOpenAIConnection } from "../index";
import { register } from "../register";

vi.mock("next/navigation", () => ({
  redirect(url: string) {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

const aad = "@cinatra-ai/openai-connector:apiKey";

function activate(development = false, nango: object = { isNangoConfigured: () => false, getPrimarySavedNangoConnection: () => null }) {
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
  // Some tests leave a service call pending forever.
  Reflect.deleteProperty(globalThis, Symbol.for("@cinatra-ai/openai-connector:serviceChanges"));
  _resetOpenAIDepsForTests();
  vi.useRealTimers();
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

const old = { apiKey: "old-key", projectId: "old-project", organizationId: "old-org" };
const fresh = { apiKey: newKey, projectId: "new-project", organizationId: "new-org" };
const partial = { banner: "savedWithoutConnectionService" };

function gate() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

function rotation(observe = (_step: string) => {}) {
  const connections = new Map([["workspace", old.apiKey]]);
  type Pointer = { providerConfigKey: string; connectionId: string; metadata?: { copyId: string } };
  let pointer: Pointer | null = { providerConfigKey: "cinatra-openai", connectionId: "workspace", metadata: { copyId: "old" } };
  const remove = vi.fn(async (_key: string, id: string) => {
    if (pointer?.connectionId === id) pointer = null;
    observe("remove");
  });
  const drop = vi.fn(async (_provider: string, id: string) => {
    connections.delete(id);
    observe("delete");
  });
  const nango = {
    isNangoConfigured: vi.fn(() => true),
    providerConfigKeys: { openai: pointer.providerConfigKey },
    connectionIds: { openai: "workspace" },
    getPrimarySavedNangoConnection: vi.fn(() => pointer),
    getNangoCredentials: vi.fn(async (_provider?: string, id = pointer?.connectionId, opts?: { forceRefresh?: boolean }) => {
      if (opts?.forceRefresh) observe("readback");
      return { apiKey: connections.get(id ?? "") };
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
    removeNangoConnectionRecord: remove,
    deleteNangoConnectionStrict: drop,
    clearNangoConnectionRecords: vi.fn(async () => { pointer = null; }),
    deleteNangoConnection: drop,
  };
  const host = activate(false, nango);
  host.keys.set("1", old.apiKey);
  const oldRow = {
    apiKey: { ciphertext: "1", iv: "iv" }, copyId: "old",
    projectId: old.projectId, organizationId: old.organizationId, defaultModel: "old-model",
    availableModels: ["old-model"], lastValidatedAt: "then", serviceTier: "flex",
  };
  host.rows.set("openai", oldRow);
  vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: "gpt-5.5" }] }));
  const save = (apiKey = newKey, projectId = "new-project") => host.save({ apiKey, projectId, organizationId: fresh.organizationId });
  return { ...host, save, nango, connections, oldBytes: JSON.stringify(oldRow) };
}

it("reads a whole connection at every await during rotation", async () => {
  const reads: Array<[string, ReturnType<typeof getConfiguredOpenAIConnection>]> = [];
  const { save } = rotation(step => reads.push([step, getConfiguredOpenAIConnection()]));
  expect(await save()).toEqual({ banner: "saved" });
  expect(reads.map(([step]) => step)).toEqual([
    "remove", "ensure", "import", "readback", "before publish", "publish",
  ]);
  for (const [step, read] of reads) {
    expect(await read, step).toMatchObject(["before publish", "publish"].includes(step) ? fresh : old);
  }
});

it("reuses the fixed id and marks each verified copy separately", async () => {
  const { save, clear, nango } = rotation();
  expect(await save()).toEqual({ banner: "saved" });
  const first = readOpenAIConnection()?.copyId;
  expect(await save("next-key", "next-project")).toEqual({ banner: "saved" });
  const second = readOpenAIConnection()?.copyId;
  expect(first).toEqual(expect.any(String));
  expect(second).toEqual(expect.any(String));
  expect(second).not.toBe(first);
  expect(nango.importNangoConnection.mock.calls.map(([record]) => record.connectionId))
    .toEqual(["workspace", "workspace"]);
  expect(nango.saveNangoConnectionRecord.mock.calls.map(([, record]) => [record.connectionId, record.metadata?.copyId]))
    .toEqual([["workspace", first], ["workspace", second]]);
  expect(nango.deleteNangoConnectionStrict).not.toHaveBeenCalled();
  expect(await clear({})).toEqual({ banner: "cleared" });
  expect(nango.removeNangoConnectionRecord.mock.calls.map(([, id]) => id)).toEqual(Array(3).fill("workspace"));
  expect(nango.deleteNangoConnectionStrict.mock.calls).toEqual([["cinatra-openai", "workspace"]]);
});

it.each([true, false])("rechecks the pointer after reading a rotated key (local key: %s)", async local => {
  const { save, nango, connections, rows } = rotation();
  if (!local) rows.set("openai", { copyId: "old", projectId: old.projectId, organizationId: old.organizationId });
  const hold = gate();
  nango.getNangoCredentials.mockImplementationOnce(async (_, id) => {
    await hold.pending;
    return { apiKey: connections.get(id!) };
  });
  const read = getConfiguredOpenAIConnection();
  expect(await save()).toEqual({ banner: "saved" });
  hold.release();
  expect(await read).toMatchObject(local ? old : fresh);
  expect(nango.getNangoCredentials).toHaveBeenCalledTimes(local ? 2 : 3);
});

it("uses the original row if its pointer read fails after a rotation", async () => {
  const { save, nango } = rotation();
  const hold = gate();
  nango.getNangoCredentials.mockImplementationOnce(async () => {
    await hold.pending;
    throw new Error("gone");
  });
  const read = getConfiguredOpenAIConnection();
  expect(await save()).toEqual({ banner: "saved" });
  hold.release();
  await expect(read).resolves.toMatchObject(old);
});

async function heldRotation() {
  const host = rotation();
  const reading = gate();
  const hold = gate();
  host.nango.getNangoCredentials.mockImplementationOnce(async () => {
    reading.release();
    await hold.pending;
    return { apiKey: newKey };
  });
  const first = host.save();
  await reading.pending;
  return { ...host, first, release: hold.release };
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
  expect(nango.getPrimarySavedNangoConnection()).toBeNull();
  expect(await getConfiguredOpenAIConnection()).toBeNull();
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
    const waitingClear = clear({});
    const hold = gate();
    const publish = nango.saveNangoConnectionRecord.getMockImplementation()!;
    nango.saveNangoConnectionRecord.mockImplementationOnce(async (...args) => {
      await hold.pending;
      await publish(...args);
    });
    await vi.advanceTimersByTimeAsync(29_000);
    release();
    await vi.advanceTimersByTimeAsync(999);
    const beforeLimit = outcome;
    await vi.advanceTimersByTimeAsync(2);
    const afterLimit = outcome;
    const disconnect = clear({});
    await vi.advanceTimersByTimeAsync(0);
    const writesWhileHeld = write.mock.calls.length;
    hold.release();
    const [a, , c] = await Promise.all([first, second, disconnect]);

    expect(a).toEqual({ banner: "saved" });
    expect(beforeLimit).toBeUndefined();
    expect(afterLimit).toMatchObject({
      banner: "error",
      error: "Another change to the OpenAI connection is still running. Nothing was changed. Try again.",
    });
    expect(await waitingClear).toEqual(afterLimit);
    expect(c).toEqual({ banner: "cleared" });
    expect(writesWhileHeld).toBe(1);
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

const removalError = { banner: "error", error: "The OpenAI connection could not be removed. Try again." };
const storageError = { banner: "error", error: "The OpenAI API key could not be stored. Nothing was changed." };

async function withinBudget(action: Promise<unknown>, ms = 5_000) {
  await vi.advanceTimersByTimeAsync(ms);
  return Promise.race([action, Promise.resolve("still pending")]);
}

for (const timing of ["immediate", "late", "never"]) {
  function failingDeletion() {
    vi.useFakeTimers();
    const host = rotation();
    const hold = gate();
    host.nango.deleteNangoConnectionStrict.mockImplementationOnce(async () => {
      if (timing !== "immediate") await hold.pending;
      throw new Error("unconfirmed");
    });
    async function finish() {
      if (timing === "late") hold.release();
      await vi.advanceTimersByTimeAsync(0);
    }
    return { ...host, finish };
  }

  it(`keeps a newer rotation after a cleanup failure (${timing})`, async () => {
    const { save, connections, nango, finish } = failingDeletion();
    nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: "mismatch" });
    expect(await withinBudget(save(), 0)).toEqual(partial);
    expect(await getConfiguredOpenAIConnection()).toMatchObject(fresh);
    const next = await withinBudget(save("next-key", "next-project"));
    expect(next).toEqual(timing === "immediate" ? { banner: "saved" } : partial);
    await finish();
    expect(nango.deleteNangoConnectionStrict).toHaveBeenCalledWith("cinatra-openai", "workspace");
    expect(connections.get("workspace")).toBe(timing === "immediate" ? "next-key" : newKey);
    if (timing !== "immediate") expect(nango.getPrimarySavedNangoConnection()).toBeNull();
    expect(await getConfiguredOpenAIConnection()).toMatchObject({
      apiKey: "next-key", projectId: "next-project", organizationId: fresh.organizationId,
    });
  });

  it(`disconnects locally and reports unconfirmed deletion (${timing})`, async () => {
    const { clear, nango, finish } = failingDeletion();
    expect(await withinBudget(clear({}))).toMatchObject({
      banner: "error",
      error: "OpenAI is disconnected here. The copy of the key at the connection service may still exist.",
    });
    await finish();
    expect(nango.getPrimarySavedNangoConnection()).toBeNull();
    expect(await getConfiguredOpenAIConnection()).toBeNull();
  });

  it(`keeps the old row when writing fails and deletion fails (${timing})`, async () => {
    const { save, write, nango, finish } = failingDeletion();
    write.mockImplementationOnce(() => { throw new Error("write failed"); });
    expect(await withinBudget(save(), 0)).toMatchObject(storageError);
    expect(nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
    expect(nango.deleteNangoConnectionStrict).toHaveBeenCalledWith(
      "cinatra-openai", nango.importNangoConnection.mock.calls[0][0].connectionId,
    );
    await finish();
    expect(await getConfiguredOpenAIConnection()).toMatchObject(old);
  });
}

it("saves locally during a late deletion and resumes imports once it ends", async () => {
  vi.useFakeTimers();
  const { save, clear, connections, nango } = rotation();
  expect(await save()).toEqual({ banner: "saved" });
  const first = nango.getPrimarySavedNangoConnection()!.connectionId;
  const hold = gate();
  nango.deleteNangoConnectionStrict.mockImplementationOnce(async (_, id) => {
    await hold.pending;
    connections.delete(id);
  });
  expect(await withinBudget(clear({}))).toMatchObject({ banner: "error" });
  expect(await withinBudget(save("next-key", "next-project"))).toEqual(partial);
  expect(await getConfiguredOpenAIConnection()).toMatchObject({ apiKey: "next-key", projectId: "next-project" });
  expect(nango.importNangoConnection).toHaveBeenCalledTimes(1);
  hold.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(connections.has(first)).toBe(false);
  expect(nango.importNangoConnection).toHaveBeenCalledTimes(1);
  expect(await save("next-key", "next-project")).toEqual({ banner: "saved" });
  expect(connections.get(nango.getPrimarySavedNangoConnection()!.connectionId)).toBe("next-key");
  expect(await getConfiguredOpenAIConnection()).toMatchObject({ apiKey: "next-key", projectId: "next-project" });
});

it("queues disconnect behind a late import and its cleanup even after timeout", async () => {
  vi.useFakeTimers();
  const { save, clear, nango, connections } = rotation();
  const importing = gate();
  const cleaning = gate();
  const drop = nango.deleteNangoConnectionStrict;
  nango.importNangoConnection.mockImplementationOnce(async input => {
    await importing.pending;
    connections.set(input.connectionId, input.credentials.apiKey);
  });
  drop.mockImplementationOnce(async (_, id) => {
    await cleaning.pending;
    connections.delete(id);
  });
  expect(await withinBudget(save(), 30_000)).toEqual(partial);
  expect(await withinBudget(clear({}))).toMatchObject({ banner: "error", error: expect.stringContaining("may still exist") });
  expect(await getConfiguredOpenAIConnection()).toBeNull();
  expect(drop).not.toHaveBeenCalled();
  importing.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(drop).toHaveBeenCalledTimes(1);
  expect(connections.get("workspace")).toBe(newKey);
  cleaning.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(drop.mock.calls).toEqual(Array(2).fill(["cinatra-openai", "workspace"]));
  expect(connections.size).toBe(0);
  expect(await getConfiguredOpenAIConnection()).toBeNull();
});

it("disconnects the dialog's service id", async () => {
  const { clear, nango, connections } = rotation();
  connections.set("dialog", "dialog-key");
  await nango.saveNangoConnectionRecord("openai", { providerConfigKey: "cinatra-openai", connectionId: "dialog" });
  expect(await getConfiguredOpenAIConnection()).toMatchObject({ apiKey: "dialog-key", projectId: old.projectId });
  expect(await clear({})).toEqual({ banner: "cleared" });
  expect(connections.has("dialog")).toBe(false);
  expect(await getConfiguredOpenAIConnection()).toBeNull();
});

it.each(["remove", "write"])("stops disconnect on local failure at %s", async step => {
  const { clear, write, nango } = rotation();
  if (step === "remove") nango.removeNangoConnectionRecord.mockRejectedValueOnce(new Error("remove failed"));
  else write.mockImplementationOnce(() => { throw new Error("write failed"); });
  nango.isNangoConfigured.mockReturnValue(false);
  expect(await clear({})).toMatchObject(removalError);
  if (step === "remove") {
    expect(write).not.toHaveBeenCalled();
    expect(nango.getPrimarySavedNangoConnection()?.connectionId).toBe("workspace");
  }
  expect(nango.deleteNangoConnectionStrict).not.toHaveBeenCalled();
  expect(await getConfiguredOpenAIConnection()).toMatchObject(old);
  expect(await clear({})).toEqual({ banner: "cleared" });
  expect(nango.deleteNangoConnectionStrict).toHaveBeenCalledWith("cinatra-openai", "workspace");
  expect(await getConfiguredOpenAIConnection()).toBeNull();
});

it("leaves the service untouched on a settings-only write failure", async () => {
  const { save, write, nango } = rotation();
  write.mockImplementationOnce(() => { throw new Error("write failed"); });
  expect(await save("")).toEqual({ banner: "error", error: "Unable to save the OpenAI settings." });
  expect(nango.importNangoConnection).not.toHaveBeenCalled();
  expect(nango.removeNangoConnectionRecord).not.toHaveBeenCalled();
  expect(nango.deleteNangoConnectionStrict).not.toHaveBeenCalled();
  expect(await getConfiguredOpenAIConnection()).toMatchObject(old);
});

it("removes the previous pointer even when the service is disabled", async () => {
  const { save, nango } = rotation();
  nango.isNangoConfigured.mockReturnValue(false);
  expect(await save()).toEqual({ banner: "saved" });
  expect(nango.getPrimarySavedNangoConnection()).toBeNull();
  expect(await getConfiguredOpenAIConnection()).toMatchObject(fresh);
});

it("stops before import if the old pointer cannot be removed", async () => {
  const { save, nango, connections } = rotation();
  nango.removeNangoConnectionRecord.mockRejectedValueOnce(new Error("failed"));
  expect(await save()).toMatchObject({ banner: "error", error: expect.stringContaining("could not be cleared") });
  expect(nango.ensureNangoIntegration).not.toHaveBeenCalled();
  expect([...connections.values()]).toEqual([old.apiKey]);
  expect(await getConfiguredOpenAIConnection()).toMatchObject(old);
});

it("falls back to the new row when publishing its pointer fails", async () => {
  const { save, nango, connections } = rotation();
  nango.saveNangoConnectionRecord.mockRejectedValueOnce(new Error("failed"));
  expect(await save()).toEqual(partial);
  expect(connections.size).toBe(0);
  expect(await getConfiguredOpenAIConnection()).toMatchObject(fresh);
});

it.each(["save", "disconnect"])("ignores a pointer published after another %s", async change => {
  vi.useFakeTimers();
  const { save, clear, nango } = rotation();
  const hold = gate();
  const publish = nango.saveNangoConnectionRecord.getMockImplementation()!;
  nango.saveNangoConnectionRecord.mockImplementationOnce(async (...args) => {
    await hold.pending;
    await publish(...args);
  });
  nango.deleteNangoConnectionStrict.mockRejectedValue(new Error("still present"));
  expect(await withinBudget(save())).toEqual(partial);
  if (change === "save") expect(await save("next-key", "next-project")).toEqual({ banner: "saved" });
  else expect(await clear({})).toMatchObject({ banner: "error", error: expect.stringContaining("may still exist") });
  hold.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(nango.getPrimarySavedNangoConnection()?.metadata?.copyId).toBe(
    nango.saveNangoConnectionRecord.mock.calls[0][1].metadata?.copyId,
  );
  nango.getNangoCredentials.mockClear();
  const read = await getConfiguredOpenAIConnection();
  expect(nango.getNangoCredentials).not.toHaveBeenCalled();
  if (change === "save") expect(read).toMatchObject({ apiKey: "next-key", projectId: "next-project" });
  else expect(read).toBeNull();
});

it.each(["ensure", "import", "readback"])("bounds verification at %s and cleans up late work", async step => {
  vi.useFakeTimers();
  const { save, nango, connections } = rotation();
  const hold = gate();
  nango.ensureNangoIntegration.mockImplementationOnce(async () => {
    if (step === "ensure") await hold.pending;
    else await new Promise(resolve => setTimeout(resolve, 10_000));
    return {};
  });
  if (step === "import") nango.importNangoConnection.mockImplementationOnce(async input => {
    await hold.pending;
    connections.set(input.connectionId, input.credentials.apiKey);
  });
  if (step === "readback") nango.getNangoCredentials.mockImplementationOnce(async () => {
    await hold.pending;
    return { apiKey: newKey };
  });
  expect(await withinBudget(save(), 30_000)).toEqual(partial);
  expect(await getConfiguredOpenAIConnection()).toMatchObject(fresh);
  expect(await withinBudget(save("next-key", "next-project"))).toEqual(partial);
  expect(await getConfiguredOpenAIConnection()).toMatchObject({ apiKey: "next-key", projectId: "next-project" });
  expect(nango.deleteNangoConnectionStrict).not.toHaveBeenCalled();
  hold.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(nango.importNangoConnection).toHaveBeenCalledTimes(step === "ensure" ? 0 : 1);
  expect([...connections.values()]).toEqual(step === "ensure" ? [old.apiKey] : []);
  expect(await getConfiguredOpenAIConnection()).toMatchObject({ apiKey: "next-key", projectId: "next-project" });
});

it("keeps the row and pointer on a disconnect removal timeout", async () => {
  vi.useFakeTimers();
  const { clear, nango, write } = rotation();
  nango.removeNangoConnectionRecord.mockImplementationOnce(() => new Promise(() => {}));
  expect(await withinBudget(clear({}))).toMatchObject(removalError);
  expect(write).not.toHaveBeenCalled();
  expect(nango.deleteNangoConnectionStrict).not.toHaveBeenCalled();
  expect(nango.getPrimarySavedNangoConnection()?.connectionId).toBe("workspace");
  expect(await getConfiguredOpenAIConnection()).toMatchObject(old);
});

it("discards an import that stored the key before rejecting", async () => {
  const { save, nango, connections } = rotation();
  nango.importNangoConnection.mockImplementationOnce(async input => {
    connections.set(input.connectionId, input.credentials.apiKey);
    throw new Error("unconfirmed");
  });
  expect(await save()).toEqual(partial);
  expect(nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  expect(connections.size).toBe(0);
  expect(await getConfiguredOpenAIConnection()).toMatchObject(fresh);
});
