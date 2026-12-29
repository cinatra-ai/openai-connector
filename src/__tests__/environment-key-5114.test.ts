import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readOpenAIConnection } from "../connection-store";
import { _resetOpenAIDepsForTests } from "../deps";
import { register } from "../register";

type Store = (input: {
  apiKey: string; projectId?: string; organizationId?: string; replace?: boolean;
}) => Promise<"stored" | "replaced" | "kept">;

const pointer = { providerConfigKey: "cinatra-openai", connectionId: "workspace" };

/** A host with a row store, a seal and, on request, a connection service that holds a key. */
function activate({ serviceKey }: { serviceKey?: string } = {}) {
  const rows = new Map<string, unknown>();
  const keys = new Map<string, string>();
  let saved = serviceKey === undefined ? null : pointer;
  const write = vi.fn((id: string, value: unknown) => { rows.set(id, value); });
  const encryptSecret = vi.fn((key: string) => {
    const ciphertext = String(keys.size + 1);
    keys.set(ciphertext, key);
    return { ciphertext, iv: "iv" };
  });
  const guard = vi.fn(async () => { throw new Error("nobody is signed in"); });
  const clearRecords = vi.fn(async () => { saved = null; });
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
    "@cinatra-ai/host:notifications": { create: async () => {} },
    "nango-system": {
      isNangoConfigured: () => serviceKey !== undefined,
      getPrimarySavedNangoConnection: () => saved,
      getNangoCredentials: async () => ({ apiKey: serviceKey }),
      clearNangoConnectionRecords: clearRecords,
    },
  };
  let surface!: { storeEnvironmentKey: Store; getConfiguredAPIKey(): Promise<string | null> };
  register({
    capabilities: {
      resolveProviders: (id: string) => services[id] ? [{ impl: services[id] }] : [],
      registerProvider(id: string, provider: { impl: typeof surface }) {
        if (id === "llm-provider-surface") surface = provider.impl;
      },
    },
    logger: { capture: async () => {} },
    ui: { registerAction() {} },
  } as never);
  return { rows, keys, write, encryptSecret, guard, clearRecords, surface };
}

describe("a key from the environment (cinatra#5114)", () => {
  const request = vi.fn();
  beforeEach(() => { vi.stubGlobal("fetch", request); });
  afterEach(() => {
    expect(request).not.toHaveBeenCalled();
    _resetOpenAIDepsForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("is stored, sealed, when no key is stored, and the calls use it", async () => {
    const { surface, rows, guard } = activate();
    expect(await surface.storeEnvironmentKey({ apiKey: " env-key ", projectId: "p", organizationId: "o" })).toBe("stored");
    expect(JSON.stringify(rows.get("openai"))).not.toContain("env-key");
    expect(readOpenAIConnection()).toMatchObject({ apiKey: "env-key", projectId: "p", organizationId: "o" });
    expect(await surface.getConfiguredAPIKey()).toBe("env-key");
    expect(guard).not.toHaveBeenCalled();
  });

  it("is stored beside settings that a disconnected row still has", async () => {
    const { surface, rows } = activate();
    rows.set("openai", { defaultModel: "chosen", loggingEnabled: true, projectId: "saved" });
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key" })).toBe("stored");
    expect(readOpenAIConnection()).toMatchObject({
      apiKey: "env-key", defaultModel: "chosen", loggingEnabled: true, projectId: "saved",
    });
  });

  it.each([true, false])("never takes the place of a stored key that is readable: %s", async (readable) => {
    const { surface, rows, keys, write } = activate();
    if (readable) keys.set("9", "saved-key");
    const row = { apiKey: { ciphertext: "9", iv: "iv" }, projectId: "saved" };
    rows.set("openai", row);
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key", projectId: "p" })).toBe("kept");
    expect(write).not.toHaveBeenCalled();
    expect(rows.get("openai")).toBe(row);
  });

  it("never takes the place of a key that only the connection service holds", async () => {
    const { surface, write, clearRecords } = activate({ serviceKey: "service-key" });
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key" })).toBe("kept");
    expect(write).not.toHaveBeenCalled();
    expect(clearRecords).not.toHaveBeenCalled();
    expect(await surface.getConfiguredAPIKey()).toBe("service-key");
  });

  it("replaces a stored key when the host asks for it, and keeps the settings", async () => {
    const { surface, rows, keys } = activate();
    keys.set("9", "saved-key");
    rows.set("openai", { apiKey: { ciphertext: "9", iv: "iv" }, defaultModel: "chosen", organizationId: "saved" });
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key", replace: true })).toBe("replaced");
    expect(readOpenAIConnection()).toMatchObject({ apiKey: "env-key", defaultModel: "chosen", organizationId: "saved" });
  });

  it("replaces a key of the connection service too, so the calls use the new one", async () => {
    const { surface } = activate({ serviceKey: "service-key" });
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key", replace: true })).toBe("replaced");
    expect(await surface.getConfiguredAPIKey()).toBe("env-key");
  });

  it("says stored when the host asks to replace and no key is there", async () => {
    const { surface } = activate();
    expect(await surface.storeEnvironmentKey({ apiKey: "env-key", replace: true })).toBe("stored");
  });

  it("stores the first of two keys that come at once", async () => {
    const { surface } = activate();
    expect(await Promise.all([
      surface.storeEnvironmentKey({ apiKey: "first" }), surface.storeEnvironmentKey({ apiKey: "second" }),
    ])).toEqual(["stored", "kept"]);
    expect(readOpenAIConnection()?.apiKey).toBe("first");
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
