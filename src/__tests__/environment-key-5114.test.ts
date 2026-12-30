import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readOpenAIConnection } from "../connection-store";
import { _resetOpenAIDepsForTests } from "../deps";
import { register } from "../register";

type Surface = {
  storeEnvironmentKey(input: {
    apiKey: string; projectId?: string; organizationId?: string; replace?: boolean;
  }): Promise<"stored" | "replaced" | "kept">;
  getConfiguredConnection(): Promise<unknown>;
  isConnectionReady(connection?: unknown): boolean;
  actions: { clearConnection(): Promise<void> };
};
type Adapter = { createAdapter(): Promise<{ generate(input: object): Promise<unknown> } | null> };

const pointer = { providerConfigKey: "cinatra-openai", connectionId: "workspace" };

/** A host with a row store, a seal and, on request, a connection service that holds a key. */
function activate({ serviceKey }: { serviceKey?: string } = {}) {
  const service = { configured: serviceKey !== undefined };
  const rows = new Map<string, unknown>();
  const keys = new Map<string, string>();
  let saved: typeof pointer | null = serviceKey === undefined ? null : pointer;
  const write = vi.fn((id: string, value: unknown) => { rows.set(id, value); });
  const encryptSecret = vi.fn((key: string) => {
    const ciphertext = String(keys.size + 1);
    keys.set(ciphertext, key);
    return { ciphertext, iv: `iv-${ciphertext}` };
  });
  const guard = vi.fn(async () => {});
  const clearRecords = vi.fn(async () => { saved = null; });
  const saveRecord = vi.fn(async (_key: string, record: typeof pointer) => { saved = record; });
  const deleteRemote = vi.fn(async () => {});
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": { read: (id: string, fallback: unknown) => rows.get(id) ?? fallback, write },
    "@cinatra-ai/host:secrets-codec": {
      encryptSecret,
      decryptSecret: ({ ciphertext }: { ciphertext: string }) => {
        const key = keys.get(ciphertext);
        if (!key) throw new Error("Cannot decrypt");
        return key;
      },
    },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "@cinatra-ai/host:extension-action-guard": { require: guard },
    "nango-system": {
      isNangoConfigured: () => service.configured,
      getPrimarySavedNangoConnection: () => saved,
      getNangoCredentials: async () => ({ apiKey: serviceKey }),
      clearNangoConnectionRecords: clearRecords,
      saveNangoConnectionRecord: saveRecord,
      deleteNangoConnection: deleteRemote,
      providerConfigKeys: { openai: pointer.providerConfigKey },
      connectionIds: { openai: pointer.connectionId },
    },
  };
  let surface!: Surface;
  let adapter!: Adapter;
  register({
    capabilities: {
      resolveProviders: (id: string) => services[id] ? [{ impl: services[id] }] : [],
      registerProvider(id: string, provider: { impl: unknown }) {
        if (id === "llm-provider-surface") surface = provider.impl as Surface;
        if (id === "llm-provider-adapter") adapter = provider.impl as Adapter;
      },
    },
    logger: { capture: async () => {} },
    ui: { registerAction() {} },
  } as never);
  return { rows, keys, write, encryptSecret, guard, clearRecords, saveRecord, deleteRemote, surface, adapter, service };
}

describe("a key from the environment (cinatra#5114)", () => {
  /** What was sent to OpenAI: the last part of the address and the headers that name the account. */
  let sent: Array<{ to: string; key: string | null; project: string | null; organization: string | null }>;
  /** How OpenAI answers the question for its models. */
  let models: (signal: AbortSignal | null | undefined) => Response | Promise<Response>;
  const outOfReach = () => { throw new TypeError("fetch failed"); };
  const lists = (...ids: string[]) => () => Response.json({ data: ids.map((id) => ({ id })) });
  const checksOf = () => sent.filter(({ to }) => to === "models");
  beforeEach(() => {
    sent = [];
    // Unless a test says more, the check gets no answer and the key stays unchecked.
    models = outOfReach;
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const to = String(url instanceof Request ? url.url : url).split("/").at(-1)!;
      const headers = new Headers(init?.headers);
      sent.push({
        to, key: headers.get("authorization"),
        project: headers.get("openai-project"), organization: headers.get("openai-organization"),
      });
      if (to === "models") return models(init?.signal);
      return Response.json({
        id: "resp_1", object: "response", status: "completed", incomplete_details: null,
        output: [{
          id: "msg_1", type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "made-up answer", annotations: [] }],
        }],
      });
    });
  });
  afterEach(() => {
    _resetOpenAIDepsForTests();
    vi.unstubAllGlobals();
  });

  /** Makes a call the way a chat turn or an agent run does, and says how it went to OpenAI. */
  async function callOf({ adapter }: ReturnType<typeof activate>) {
    await (await adapter.createAdapter())!.generate({ system: "s", prompt: "p", model: "made-up-model" });
    const calls = sent.filter(({ to }) => to === "responses");
    expect(calls).toHaveLength(1);
    const { key, project, organization } = calls[0];
    return { key, project, organization };
  }
  const isReady = async ({ surface }: ReturnType<typeof activate>) =>
    surface.isConnectionReady(await surface.getConfiguredConnection());

  /** A row whose key a person saved, so it is checked. */
  const checked = {
    apiKey: { ciphertext: "9", iv: "iv" }, projectId: "saved", defaultModel: "chosen", loggingEnabled: true,
    lastValidatedAt: "2026-01-02T03:04:05.000Z", availableModels: ["model-of-the-saved-key"],
  };
  function withSavedKey(over: Parameters<typeof activate>[0] = {}) {
    const host = activate(over);
    host.keys.set("9", "saved-key");
    host.rows.set("openai", checked);
    return host;
  }

  it("is stored, sealed, when no key is stored, and a call goes out with it", async () => {
    const host = activate();
    expect(await host.adapter.createAdapter()).toBeNull();
    expect(await host.surface.storeEnvironmentKey({ apiKey: " env-key ", projectId: "p", organizationId: "o" })).toBe("stored");
    expect(JSON.stringify(host.rows.get("openai"))).not.toContain("env-key");
    // Nobody is signed in at boot.
    expect(host.guard).not.toHaveBeenCalled();
    expect(await isReady(host)).toBe(false);
    expect(await callOf(host)).toEqual({ key: "Bearer env-key", project: "p", organization: "o" });
  });

  it("is stored beside the settings that the row already has", async () => {
    const { surface, rows } = activate();
    rows.set("openai", { defaultModel: "chosen", loggingEnabled: true, projectId: "saved" });
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key" })).toBe("stored");
    expect(readOpenAIConnection()).toMatchObject({
      apiKey: "env-key", defaultModel: "chosen", loggingEnabled: true, projectId: "saved",
    });
  });

  it.each([true, false])("never takes the place of a stored key that is readable: %s", async (readable) => {
    const { surface, rows, keys, write } = withSavedKey();
    if (!readable) keys.clear();
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key", projectId: "p" })).toBe("kept");
    expect(write).not.toHaveBeenCalled();
    expect(rows.get("openai")).toBe(checked);
  });

  it.each([true, false])("replaces the key of the row, readable: %s, with one write when the host asks for it", async (readable) => {
    const host = withSavedKey();
    if (!readable) host.keys.clear();
    expect(await isReady(host)).toBe(readable);
    expect(await host.surface.storeEnvironmentKey({ apiKey: "env-key", organizationId: "o", replace: true })).toBe("replaced");
    expect(host.write).toHaveBeenCalledTimes(1);
    // The check and the list of models were those of the former key.
    expect(await isReady(host)).toBe(false);
    expect(readOpenAIConnection()).toMatchObject({ defaultModel: "chosen", loggingEnabled: true, availableModels: [] });
    expect(await callOf(host)).toEqual({ key: "Bearer env-key", project: "saved", organization: "o" });
  });

  it.each([
    [false, true, false], [false, false, false], [true, true, false], [true, false, false],
    [false, true, true], [false, false, true], [true, true, true], [true, false, true],
  ])("never touches a key that the connection service holds (replace: %s, service on: %s, a key in the row too: %s)", async (replace, on, inRow) => {
    const host = inRow ? withSavedKey({ serviceKey: "service-key" }) : activate({ serviceKey: "service-key" });
    host.service.configured = on;
    if (inRow) host.rows.set("openai", { ...checked, lastValidatedAt: undefined });
    models = lists("model-a");
    expect(await host.surface.storeEnvironmentKey({ apiKey: "env-key", replace })).toBe("kept");
    expect(sent).toEqual([]);
    for (const change of [host.write, host.clearRecords, host.saveRecord, host.deleteRemote]) expect(change).not.toHaveBeenCalled();
    host.service.configured = true;
    expect(await callOf(host)).toMatchObject({ key: "Bearer service-key" });
  });

  // A record that lost a part cannot be read, but it is what a person saved.
  const incomplete: Array<[string, unknown]> = [
    ["without its iv", { ciphertext: "9" }],
    ["with an iv that is no text", { ciphertext: "9", iv: 1 }],
    ["without its text", { iv: "iv" }],
    ["that is a plain text", "made-up"],
  ];
  it.each(incomplete)("never takes the place of a stored key record %s", async (_what, apiKey) => {
    const host = activate();
    const row = { ...checked, apiKey };
    host.rows.set("openai", row);
    expect(await host.surface.storeEnvironmentKey({ apiKey: "env-key" })).toBe("kept");
    expect(host.write).not.toHaveBeenCalled();
    expect(host.rows.get("openai")).toBe(row);
  });

  it.each(incomplete)("replaces a stored key record %s when the host asks for it", async (_what, apiKey) => {
    const host = activate();
    host.rows.set("openai", { ...checked, apiKey });
    expect(await host.surface.storeEnvironmentKey({ apiKey: "env-key", replace: true })).toBe("replaced");
    expect(host.write).toHaveBeenCalledTimes(1);
    expect(await callOf(host)).toMatchObject({ key: "Bearer env-key", project: "saved" });
  });

  it.each([[undefined], [null], [""]])("is stored when the key of the row is %j", async (apiKey) => {
    const host = activate();
    host.rows.set("openai", { ...checked, apiKey });
    expect(await host.surface.storeEnvironmentKey({ apiKey: "env-key" })).toBe("stored");
    expect(await callOf(host)).toMatchObject({ key: "Bearer env-key" });
  });

  it("leaves the stored key in use when the new one cannot be written", async () => {
    const host = withSavedKey();
    host.write.mockImplementationOnce(() => { throw new Error("made-up failure"); });
    await expect(host.surface.storeEnvironmentKey({ apiKey: "env-key", replace: true })).rejects.toThrow("made-up failure");
    expect(host.rows.get("openai")).toBe(checked);
    expect(await callOf(host)).toMatchObject({ key: "Bearer saved-key" });
  });

  it("reads as connected after the boot, with the models of its own, when OpenAI takes it", async () => {
    const host = withSavedKey();
    models = lists("model-b", "model-a");
    expect(await host.surface.storeEnvironmentKey({ apiKey: "env-key", organizationId: "o", replace: true })).toBe("replaced");
    // The check asks with the key, the project and the organization that the calls use.
    expect(sent).toEqual([{ to: "models", key: "Bearer env-key", project: "saved", organization: "o" }]);
    expect(await isReady(host)).toBe(true);
    expect(readOpenAIConnection()).toMatchObject({
      apiKey: "env-key", defaultModel: "chosen", loggingEnabled: true, availableModels: ["model-a", "model-b"],
    });
    expect(readOpenAIConnection()?.lastValidatedAt).not.toBe(checked.lastValidatedAt);
  });

  it.each<[string, () => Response]>([
    ["refuses it", () => new Response(null, { status: 401 })], ["is out of reach", outOfReach],
  ])("stays stored and unchecked when OpenAI %s, and a call still goes out with it", async (_what, answer) => {
    const host = activate();
    models = answer;
    expect(await host.surface.storeEnvironmentKey({ apiKey: "env-key" })).toBe("stored");
    expect(sent).toEqual([{ to: "models", key: "Bearer env-key", project: null, organization: null }]);
    expect(await isReady(host)).toBe(false);
    expect(await callOf(host)).toMatchObject({ key: "Bearer env-key" });
  });

  it("waits five seconds for OpenAI, then ends the request and keeps the key", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const ended = vi.fn();
    try {
      const host = activate();
      models = (signal) => new Promise((_answer, fail) => {
        signal?.addEventListener("abort", () => { ended(); fail(signal.reason); });
      });
      const outcome = vi.fn();
      const storing = host.surface.storeEnvironmentKey({ apiKey: "env-key" }).then(outcome);
      await vi.waitFor(() => expect(checksOf()).toHaveLength(1));
      expect(timeout.mock.calls).toEqual([[5_000]]);
      expect(outcome).not.toHaveBeenCalled();
      limit.abort(new DOMException("too late", "TimeoutError"));
      // The request itself hears of the limit; without its signal it would go on.
      expect(ended).toHaveBeenCalledTimes(1);
      await storing;
      expect(outcome).toHaveBeenCalledWith("stored");
      expect(await isReady(host)).toBe(false);
      expect(readOpenAIConnection()?.apiKey).toBe("env-key");
    } finally {
      timeout.mockRestore();
    }
  });

  it("is checked by the next boot when the first one could not reach OpenAI, and then no more", async () => {
    const host = activate();
    const boot = () => host.surface.storeEnvironmentKey({ apiKey: "env-key" });
    expect(await boot()).toBe("stored");
    expect(await isReady(host)).toBe(false);
    models = lists("model-a");
    expect(await boot()).toBe("kept");
    expect(await isReady(host)).toBe(true);
    expect(readOpenAIConnection()).toMatchObject({ apiKey: "env-key", availableModels: ["model-a"] });
    expect(await boot()).toBe("kept");
    expect(checksOf()).toHaveLength(2);
  });

  it("does not mark another key that was stored while OpenAI was asked", async () => {
    const host = activate();
    let answer!: (response: Response) => void;
    models = () => new Promise((done) => { answer = done; });
    const first = host.surface.storeEnvironmentKey({ apiKey: "slow-key" });
    await vi.waitFor(() => expect(checksOf()).toHaveLength(1));
    models = outOfReach;
    expect(await host.surface.storeEnvironmentKey({ apiKey: "next-key", replace: true })).toBe("replaced");
    answer(lists("model-of-the-slow-key")());
    expect(await first).toBe("stored");
    expect(readOpenAIConnection()).toMatchObject({ apiKey: "next-key", availableModels: [] });
    expect(await isReady(host)).toBe(false);
  });

  // Another process can write the row at any time, so the check itself never writes it.
  it.each([
    ["another key", { apiKey: { ciphertext: "8", iv: "iv-8" } }],
    ["another project", { projectId: "other" }],
    ["another organization", { organizationId: "other" }],
  ])("says nothing about %s that another process stored meanwhile, and leaves it", async (_what, change) => {
    const host = activate();
    host.keys.set("8", "other-key");
    let row: unknown;
    models = () => {
      row = { ...(host.rows.get("openai") as object), ...change };
      host.rows.set("openai", row);
      return lists("model-a")();
    };
    expect(await host.surface.storeEnvironmentKey({ apiKey: "env-key", projectId: "p", organizationId: "o" })).toBe("stored");
    expect(host.rows.get("openai")).toBe(row);
    expect(await isReady(host)).toBe(false);
    expect(readOpenAIConnection()?.availableModels).toEqual([]);
  });

  it("writes the row once and the result of the check beside it, without the key", async () => {
    const host = activate();
    models = lists("model-a");
    await host.surface.storeEnvironmentKey({ apiKey: "env-key" });
    expect(host.write.mock.calls.map(([id]) => id)).toEqual(["openai", "openai-key-check"]);
    expect(host.rows.get("openai-key-check")).toEqual({
      key: JSON.stringify(["iv-1", null, null]), lastValidatedAt: expect.any(String), availableModels: ["model-a"],
    });
  });

  it.each([
    ["its models are not all texts", { availableModels: ["model-a", 7] }],
    ["its models are no list", { availableModels: "model-a" }],
    ["it has no time", { lastValidatedAt: undefined }],
  ])("does not count the record of a check when %s", async (_what, change) => {
    const host = activate();
    models = lists("model-a");
    await host.surface.storeEnvironmentKey({ apiKey: "env-key" });
    expect(await isReady(host)).toBe(true);
    host.rows.set("openai-key-check", { ...(host.rows.get("openai-key-check") as object), ...change });
    expect(await isReady(host)).toBe(false);
    expect(readOpenAIConnection()?.availableModels).toEqual([]);
  });

  it("does not wait for another change to record the check", async () => {
    const host = activate();
    let answer!: (response: Response) => void;
    models = () => new Promise((done) => { answer = done; });
    const storing = host.surface.storeEnvironmentKey({ apiKey: "env-key" });
    await vi.waitFor(() => expect(checksOf()).toHaveLength(1));
    let release!: () => void;
    host.clearRecords.mockReturnValueOnce(new Promise<void>((done) => { release = done; }));
    const disconnect = host.surface.actions.clearConnection().catch(() => {});
    await vi.waitFor(() => expect(host.clearRecords).toHaveBeenCalledTimes(1));
    answer(lists("model-a")());
    expect(await storing).toBe("stored");
    // The check is recorded while the disconnect still waits.
    expect(host.rows.get("openai-key-check")).toMatchObject({ availableModels: ["model-a"] });
    release();
    await disconnect;
    // The key is gone, and the result of its check marks nothing.
    expect(readOpenAIConnection()).toMatchObject({ availableModels: [] });
    expect(readOpenAIConnection()?.lastValidatedAt).toBeUndefined();
  });

  it("says stored when the host asks to replace and no key is there", async () => {
    const { surface } = activate();
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key", replace: true })).toBe("stored");
  });

  it("waits for a change that is running, so a disconnect that began first does not remove it", async () => {
    const host = withSavedKey();
    let deleted!: () => void;
    host.deleteRemote.mockReturnValueOnce(new Promise<void>((done) => { deleted = done; }));
    // The action ends with a redirect, which is an error for the one who calls it.
    const disconnect = host.surface.actions.clearConnection().catch(() => {});
    await vi.waitFor(() => expect(host.deleteRemote).toHaveBeenCalledTimes(1));
    const storing = host.surface.storeEnvironmentKey({ apiKey: "env-key" });
    deleted();
    await disconnect;
    expect(await storing).toBe("stored");
    expect(await callOf(host)).toMatchObject({ key: "Bearer env-key" });
  });

  it("refuses a blank key and writes nothing", async () => {
    const { surface, write } = activate();
    await expect(surface.storeEnvironmentKey({ apiKey: "  " })).rejects.toThrow("The environment supplies no OpenAI key.");
    expect(write).not.toHaveBeenCalled();
  });

  it("writes nothing when the key cannot be sealed, and the error does not name it", async () => {
    const { surface, write, encryptSecret } = activate();
    encryptSecret.mockImplementationOnce((key: string) => { throw new Error(`Cannot seal ${key}`); });
    const error = await surface.storeEnvironmentKey({ apiKey: "env-key" }).catch((e: unknown) => e);
    expect(error).toEqual(new Error("The OpenAI key of the environment could not be stored."));
    expect(String((error as Error).cause)).not.toContain("env-key");
    expect(write).not.toHaveBeenCalled();
  });
});
