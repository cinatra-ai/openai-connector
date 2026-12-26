import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeOpenAIConnectionActions } from "../actions-core";
import { readOpenAIConnection } from "../connection-store";
import { _resetOpenAIDepsForTests, registerOpenAIConnector, type OpenAINangoCapability } from "../deps";
import {
  getConfiguredOpenAIConnection as read, getOpenAILoggingSettings,
  getOpenAIAPIStatus, isOpenAIConnectionReady, saveOpenAILoggingSettings,
} from "../index";
import { registerOpenAIUiActions } from "../register-ui-actions";

vi.mock("next/navigation", () => ({
  redirect(url: string) {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

const old = { apiKey: "sk-firstMarker-endFirst", projectId: "p1", organizationId: "o1", defaultModel: "gpt-5.5" };
const fresh = { apiKey: "sk-secondMarker-endSecond", projectId: "p2", organizationId: "o2", defaultModel: "gpt-5.6" };
const success = "OpenAI API was successfully connected.";
const earlier = " The earlier copy of the key at the connection service may still exist.";
const notTaken = "The connection service did not take the key. Nothing was changed.";
const notSaved = "Unable to save the OpenAI settings. Nothing was changed.";
const warning = "OpenAI is disconnected here. The copy of the key at the connection service may still exist.";
const removed = "The OpenAI connection was removed meanwhile. Nothing was saved.";
const changed = "Nothing was saved: the OpenAI key, project or organization was changed meanwhile. Reload the page and save again.";
const unreadable = "The saved OpenAI key could not be read.";
const failure = (message: string) => ({ banner: "error", error: message, message });
const secret = new Error("service text " + fresh.apiKey);
const saved = { banner: "saved" };
const cleared = { banner: "cleared" };

type Pointer = NonNullable<ReturnType<OpenAINangoCapability["getPrimarySavedConnection"]>>;
type Copy = Pointer & { apiKey: string };
type Step = "ensure" | "import" | "read" | "delete" | "publish" | "clear";
type Mode = "reject" | "lost" | "late" | "never" | "null" | "wrong";
const address = (p: Pointer) => p.providerConfigKey + "/" + p.connectionId;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async () => Response.json({
    data: [old.defaultModel, fresh.defaultModel, "gpt-6.3-astra"].map(id => ({ id })),
  }));
});

afterEach(() => {
  _resetOpenAIDepsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(initial: "saved" | "dialog" | "empty" = "saved") {
  const { apiKey, ...metadata } = old;
  let pointer: Pointer | null = initial === "empty" ? null : {
    connectionId: "original", providerConfigKey: "other",
    metadata: initial === "dialog" ? undefined : metadata,
  };
  const copies = new Map<string, Copy>();
  if (pointer) copies.set(address(pointer), { ...pointer, apiKey });
  const modes: Partial<Record<Step, Mode>> = {};
  let resume!: () => void;
  async function step<T>(name: Step, effect: (mode?: Mode) => T) {
    const mode = modes[name];
    delete modes[name];
    if (mode === "reject") throw secret;
    if (mode === "late") await new Promise<void>(resolve => { resume = resolve; });
    if (mode === "never") await new Promise(() => {});
    const result = effect(mode);
    if (mode === "lost") throw secret;
    return result;
  }

  const nango: OpenAINangoCapability = {
    isConfigured: () => true,
    providerConfigKeys: { openai: "provider" },
    getPrimarySavedConnection: () => pointer,
    ensureIntegration: () => step("ensure", () => {}),
    importConnection: ({ credentials, ...record }) => step("import", () => {
      copies.set(address(record), structuredClone({ ...record, apiKey: credentials.apiKey }));
    }),
    getCredentials: (provider, id, opts) => step("read", mode => {
      if (mode === "null") return null;
      const copy = copies.get(provider + "/" + id);
      if (!copy) return null;
      if (mode === "wrong" || (id !== pointer?.connectionId && !opts?.forceRefresh)) return "stale";
      return { apiKey: copy.apiKey };
    }),
    saveConnectionRecord: (_, record) => step("publish", () => { pointer = structuredClone(record); }),
    clearConnectionRecords: () => step("clear", () => { pointer = null; }),
    deleteConnectionStrict: (provider, id) => step("delete", () => { copies.delete(provider + "/" + id); }),
  };
  let row: unknown;
  const notify = vi.fn(async (_input: { body: string }) => {});
  const capture = vi.fn(async () => {});
  registerOpenAIConnector({
    nango, createNotification: notify, captureLog: capture,
    captureLogDirectory: () => "", isAppDevelopmentMode: () => false,
    readConnectorConfigFromDatabase: <T,>(_id: string, fallback: T) => (row ?? fallback) as T,
    writeConnectorConfigToDatabase: (_, value) => { row = value; },
  });
  const requireManage = async () => {};
  const actions = makeOpenAIConnectionActions(requireManage);
  type Handler = (input?: unknown) => Promise<unknown>;
  const handlers: Record<string, Handler> = {};
  registerOpenAIUiActions({
    ui: { registerAction: ({ id, handler }: { id: string; handler: Handler }) => { handlers[id] = handler; } },
  } as never, { requireManage, actions });

  async function check(expected: Partial<typeof old> | null, keys: string[], body?: string) {
    await vi.advanceTimersByTimeAsync(0);
    const connection = await read();
    if (expected) expect(connection).toMatchObject(expected);
    else expect(connection).toBeNull();
    expect([...copies.values()].map(c => c.apiKey).sort()).toEqual([...keys].sort());
    expect(notify.mock.calls.map(([input]) => input.body)).toEqual(body ? [body] : []);
    const visible = [row, pointer, ...Array.from(copies.values(), c => c.metadata),
      notify.mock.calls, capture.mock.calls, vi.mocked(console.warn).mock.calls, vi.mocked(console.error).mock.calls];
    expect(JSON.stringify(visible)).not.toMatch(/firstMarker|secondMarker|endFirst|endSecond|service text/i);
  }

  return {
    modes, copies, nango, check, resume: () => resume(), row: () => row, pointer: () => pointer,
    save: handlers.saveConnection, clear: handlers.clearConnection, current: handlers.currentConfig,
    tiers: async () => ((await handlers.listServiceTiers()) as { options: Array<{ value: string }> }).options.map(o => o.value),
    rewrite() {
      const { apiKey: _, ...record } = copies.get(address(pointer!))!;
      pointer = structuredClone(record);
    },
  };
}

it("publishes a first connection and keeps both preferences after disconnect", async () => {
  const s = setup("empty");
  await saveOpenAILoggingSettings(true);
  expect(await s.save({ ...fresh, promptCachingEnabled: true })).toEqual(saved);
  await s.check(fresh, [fresh.apiKey], success);
  expect(s.pointer()?.connectionId).toMatch(/^cinatra-openai-[0-9a-f-]{36}$/);
  expect(await read()).toMatchObject({
    availableModels: expect.arrayContaining([old.defaultModel, fresh.defaultModel]),
    lastValidatedAt: expect.any(String), promptCachingEnabled: true, loggingEnabled: true,
  });
  expect(await s.clear()).toEqual(cleared);
  await s.check(null, [], success);
  expect(s.row()).toEqual({ loggingEnabled: true, promptCachingEnabled: true });
});

it.each([true, false])("survives a webhook rewrite after saving with a new key = %s", async replace => {
  const s = setup();
  const expected = { ...fresh, apiKey: replace ? fresh.apiKey : old.apiKey };
  expect(await s.save({ ...fresh, apiKey: replace ? fresh.apiKey : "", serviceTier: "priority" })).toEqual(saved);
  await s.check(expected, [expected.apiKey], success);
  const published = s.pointer();
  expect(published?.connectionId).not.toBe("original");
  s.rewrite();
  expect(s.pointer()).toEqual(published);
  expect(await read()).toMatchObject({ serviceTier: "priority", lastValidatedAt: expect.any(String) });
  await s.check(expected, [expected.apiKey], success);
});

it("uses a dialog key without borrowing scope or a model", async () => {
  const s = setup("dialog");
  await s.check({ apiKey: old.apiKey, projectId: undefined, organizationId: undefined, defaultModel: undefined }, [old.apiKey]);
  expect(getOpenAIAPIStatus().status).toBe("connected");
  expect(isOpenAIConnectionReady()).toBe(false);
  expect(await s.save({ ...fresh, apiKey: "" })).toEqual(saved);
  await s.check({ ...fresh, apiKey: old.apiKey }, [old.apiKey], success);
  expect(isOpenAIConnectionReady()).toBe(true);
});

for (const name of ["ensure", "import", "read"] as const) {
  it.each(["reject", "lost", "late", "never"] as const)(name + " %s preserves the previous connection", async mode => {
    const s = setup();
    s.modes[name] = mode;
    const result = s.save(fresh);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await result).toEqual(failure(notTaken));
    if (mode === "late") s.resume();
    await s.check(old, [old.apiKey]);
  });
}

it("shares the deadline between steps", async () => {
  const s = setup();
  s.modes.ensure = s.modes.import = "late";
  const result = s.save(fresh);
  await vi.advanceTimersByTimeAsync(25_000);
  s.resume();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await result).toEqual(failure(notTaken));
  s.resume();
  await s.check(old, [old.apiKey]);
});

it.each(["wrong", "null"] as const)("refuses a %s read-back", async mode => {
  const s = setup();
  s.modes.read = mode;
  expect(await s.save(fresh)).toEqual(failure(notTaken));
  await s.check(old, [old.apiKey]);
});

it.each(["reject", "lost"] as const)("resolves a pointer write that reports failure (%s)", async mode => {
  const s = setup();
  s.modes.publish = mode;
  const landed = mode === "lost";
  expect(await s.save(fresh)).toEqual(landed ? saved : failure(notSaved));
  if (landed) await s.check(fresh, [fresh.apiKey], success);
  else await s.check(old, [old.apiKey]);
});

it("returns before cleanup and logs a single safe line on failure", async () => {
  const s = setup();
  s.modes.import = "lost";
  s.modes.delete = "late";
  expect(await s.save(fresh)).toEqual(failure(notTaken));
  await s.check(old, [old.apiKey, fresh.apiKey]);
  s.resume();
  await s.check(old, [old.apiKey]);
  s.modes.publish = s.modes.delete = "reject";
  expect(await s.save(fresh)).toEqual(failure(notSaved));
  await s.check(old, [old.apiKey, fresh.apiKey]);
  expect(vi.mocked(console.warn).mock.calls).toEqual([["Could not confirm removal of the unpublished OpenAI key."]]);
});

for (const name of ["save", "clear"] as const) {
  it.each(["reject", "lost", "never", "late"] as const)(name + " warns on unconfirmed deletion (%s)", async mode => {
    const s = setup();
    s.modes.delete = mode;
    const result = s[name](fresh);
    await vi.advanceTimersByTimeAsync(5_000);
    const replace = name === "save";
    expect(await result).toEqual(replace ? saved : failure(warning));
    const keys = replace ? [fresh.apiKey] : [];
    const body = replace ? success + earlier : undefined;
    await s.check(replace ? fresh : null, mode === "lost" ? keys : [...keys, old.apiKey], body);
    if (mode === "late") {
      s.resume();
      await s.check(replace ? fresh : null, keys, body);
    }
  });
}

it("clears the stored provider and permits a later save", async () => {
  const s = setup();
  expect(await s.clear()).toEqual(cleared);
  await s.check(null, []);
  expect(await s.save(fresh)).toEqual(saved);
  await s.check(fresh, [fresh.apiKey], success);
});

it("leaves unreferenced keys alone when disconnected", async () => {
  const s = setup("empty");
  s.copies.set("provider/workspace", { providerConfigKey: "provider", connectionId: "workspace", apiKey: old.apiKey });
  s.modes.delete = "reject";
  expect(await s.clear()).toEqual(failure("OpenAI is not connected."));
  await s.check(null, [old.apiKey]);
});

it("reports a failed local clear", async () => {
  const s = setup();
  s.modes.clear = "reject";
  expect(await s.clear()).toEqual(failure("The OpenAI connection could not be removed. Try again."));
  await s.check(old, [old.apiKey]);
});

it("removes the copy when the local clear lands but reports an error", async () => {
  const s = setup();
  s.modes.clear = "lost";
  expect(await s.clear()).toEqual(cleared);
  await s.check(null, []);
});

it.each(["saved", "empty"] as const)("disconnect invalidates a stalled save starting from %s", async initial => {
  const s = setup(initial);
  s.modes.import = "late";
  const result = s.save(fresh);
  await vi.advanceTimersByTimeAsync(0);
  expect(await s.clear()).toEqual(initial === "empty" ? failure("OpenAI is not connected.") : cleared);
  await s.check(null, []);
  s.resume();
  expect(await result).toEqual(failure(removed));
  await s.check(null, []);
});

it("disconnects while an import never answers", async () => {
  const s = setup();
  s.modes.import = "never";
  const result = s.save(fresh);
  await vi.advanceTimersByTimeAsync(0);
  expect(await s.clear()).toEqual(cleared);
  await s.check(null, []);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await result).toEqual(failure(notTaken));
  await s.check(null, []);
});

it("lets readers use the old connection while two saves compete", async () => {
  const s = setup();
  s.modes.read = "late";
  const slower = s.save({ ...fresh, apiKey: "competing-key" });
  await vi.advanceTimersByTimeAsync(0);
  await s.check(old, ["competing-key", old.apiKey]);
  expect(await s.save(fresh)).toEqual(saved);
  s.resume();
  expect(await slower).toEqual(failure(changed));
  await s.check(fresh, [fresh.apiKey], success);
});

it("retries a read whose copy disappeared during publication", async () => {
  const s = setup();
  s.modes.read = "late";
  const reading = read();
  expect(await s.save(fresh)).toEqual(saved);
  s.resume();
  expect(await reading).toMatchObject(fresh);
  await s.check(fresh, [fresh.apiKey], success);
});

it("times out an unreadable key without changing the connection", async () => {
  const s = setup();
  s.modes.read = "never";
  const result = read();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await result).toEqual(s.pointer()?.metadata);
  await s.check(old, [old.apiKey]);
});

it("ignores malformed metadata and tolerates a missing extension", async () => {
  const s = setup();
  s.pointer()!.metadata = { projectId: 1, defaultModel: {}, availableModels: ["x", 1], serviceTier: false };
  expect(readOpenAIConnection()).toEqual({});
  expect(await s.current()).toEqual({ defaultModel: "latest", serviceTier: "default" });
  s.nango.getPrimarySavedConnection = () => { throw secret; };
  // The host shows an empty form then.
  await expect(s.current()).rejects.toThrow(unreadable);
  expect(getOpenAILoggingSettings().enabled).toBe(false);
  expect(isOpenAIConnectionReady({ lastValidatedAt: "then" })).toBe(false);
  expect(await read()).toBeNull();
  await expect(read(undefined, { requireKey: true })).rejects.toThrow(unreadable);
});

it("queues a disconnect behind a local publication and removes the published copy", async () => {
  const s = setup();
  s.modes.publish = "late";
  const saving = s.save(fresh);
  await vi.advanceTimersByTimeAsync(0);
  const clearing = s.clear();
  await s.check(old, [old.apiKey, fresh.apiKey]);
  s.resume();
  expect(await saving).toEqual(saved);
  expect(await clearing).toEqual(cleared);
  await s.check(null, [], success);
});

it("does not delete a lost import that the dialog has published", async () => {
  const s = setup("empty");
  s.modes.read = "late";
  const saving = s.save(fresh);
  await vi.advanceTimersByTimeAsync(0);
  const [copy] = s.copies.values();
  await s.nango.saveConnectionRecord("openai", {
    providerConfigKey: copy.providerConfigKey, connectionId: copy.connectionId, metadata: copy.metadata,
  });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await saving).toEqual(failure(notTaken));
  s.resume();
  await s.check(fresh, [fresh.apiKey]);
});

it("stops after three failed reads even if a fourth pointer would work", async () => {
  const s = setup();
  const pointers = ["missing1", "missing2", "missing3"].map(connectionId => ({
    connectionId, providerConfigKey: "other",
  }));
  s.nango.getPrimarySavedConnection = () => pointers.shift() ?? s.pointer();
  await expect(read(undefined, { requireKey: true })).rejects.toThrow(unreadable);
  await s.check(old, [old.apiKey]);
});

it("keeps the previous connection when the provider rejects the key", async () => {
  const s = setup();
  vi.stubGlobal("fetch", async () => new Response(secret.message, { status: 401 }));
  expect(await s.save(fresh)).toEqual(failure(
    "OpenAI refused to list its models (HTTP 401). Check the API key, the project and the organization.",
  ));
  await s.check(old, [old.apiKey]);
});

it("leaves setup untouched without a configured service", async () => {
  const s = setup("empty");
  s.nango.isConfigured = () => false;
  expect(await s.save(fresh)).toEqual(failure(
    "Configure the connection service first so OpenAI API requests can authenticate.",
  ));
  await s.check(null, []);
});

it("keeps the scope, model and tier from the starting pointer on a blank form", async () => {
  const s = setup();
  s.pointer()!.metadata!.serviceTier = "flex";
  expect(await s.save({ projectId: " ", organizationId: "" })).toEqual(saved);
  expect(await read()).toMatchObject({ serviceTier: "flex" });
  await s.check(old, [old.apiKey], success);
});

it.each(["flex", "priority"])("switches from %s to Standard", async tier => {
  const s = setup();
  s.pointer()!.metadata!.serviceTier = tier;
  expect(await s.save({ serviceTier: "default" })).toEqual(saved);
  expect((await read())?.serviceTier).toBe("default");
});

it.each(["ensure", "import", "read"] as const)("reports a settings failure at %s without a new key", async step => {
  const s = setup();
  if (step === "read") {
    vi.spyOn(s.nango, "getCredentials").mockResolvedValueOnce(old.apiKey);
  }
  s.modes[step] = "reject";
  expect(await s.save({ serviceTier: "priority" })).toEqual(failure(notSaved));
  await s.check(old, [old.apiKey]);
});

it.each(["flex", "priority"])("keeps %s when the page could not load the saved values", async tier => {
  const s = setup();
  s.pointer()!.metadata!.serviceTier = tier;
  // The page then selects the first option, or sends nothing when the list failed too.
  const [first] = await s.tiers();
  expect(first).toBe(tier);
  for (const serviceTier of [first, ""]) {
    expect(await s.save({ serviceTier })).toEqual(saved);
    expect((await read())?.serviceTier).toBe(tier);
  }
  vi.spyOn(s.nango, "getPrimarySavedConnection").mockImplementation(() => { throw new Error(); });
  await expect(s.tiers()).rejects.toThrow(unreadable);
  await expect(s.current()).rejects.toThrow(unreadable);
});

it("lists Standard first without a connection", async () => {
  expect(await setup("empty").tiers()).toEqual(["default", "flex", "priority"]);
});

it("does not echo a key pasted into a model field", async () => {
  const s = setup();
  expect(await s.save({ ...fresh, defaultModel: fresh.apiKey })).toEqual(
    failure("Unable to validate the OpenAI API connection."),
  );
  await s.check(old, [old.apiKey]);
});
