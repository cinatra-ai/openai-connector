import { afterEach, describe, expect, it, vi } from "vitest";
import { _resetOpenAIDepsForTests } from "../deps";
import { register } from "../register";

type Surface = { readStoredSettings(): Promise<Record<string, unknown>> };

/** A host whose row store holds `row`, with a saved pointer at the connection service on request. */
function activate(row: unknown, { servicePointer = false } = {}) {
  const decryptSecret = vi.fn(() => { throw new Error("Cannot decrypt"); });
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": { read: (_id: string, fallback: unknown) => row ?? fallback, write: vi.fn() },
    "@cinatra-ai/host:secrets-codec": { encryptSecret: vi.fn(), decryptSecret },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "nango-system": {
      isNangoConfigured: () => servicePointer,
      getPrimarySavedNangoConnection: () => (servicePointer ? { providerConfigKey: "cinatra-openai", connectionId: "workspace" } : null),
      providerConfigKeys: { openai: "cinatra-openai" },
      connectionIds: { openai: "workspace" },
    },
  };
  let surface!: Surface;
  register({
    capabilities: {
      resolveProviders: (id: string) => (services[id] ? [{ impl: services[id] }] : []),
      registerProvider(id: string, provider: { impl: unknown }) {
        if (id === "llm-provider-surface") surface = provider.impl as Surface;
      },
    },
    logger: { capture: async () => {} },
    ui: { registerAction() {} },
  } as never);
  return { surface, decryptSecret };
}

const key = { ciphertext: "sealed-bytes", iv: "iv-bytes" };
const stored = {
  projectId: "project-1", organizationId: "organization-1", defaultModel: "gpt-5.5",
  serviceTier: "priority", availableModels: ["gpt-5.5"], lastValidatedAt: "2026-01-01T00:00:00.000Z",
};

describe("what is stored, without the key (cinatra#5114)", () => {
  afterEach(() => _resetOpenAIDepsForTests());

  it("gives the stored settings and that a key is stored, without reading the key", async () => {
    const { surface, decryptSecret } = activate({ ...stored, apiKey: key, other: "not a setting" });
    await expect(surface.readStoredSettings()).resolves.toStrictEqual({ keyStored: true, ...stored });
    expect(decryptSecret).not.toHaveBeenCalled();
  });

  it("says that no key is stored when nothing is stored", async () => {
    await expect(activate(null).surface.readStoredSettings()).resolves.toStrictEqual({ keyStored: false });
  });

  it("gives the settings of a row that holds no key", async () => {
    const answer = await activate({ projectId: "project-1" }).surface.readStoredSettings();
    expect(answer).toMatchObject({ keyStored: false, projectId: "project-1" });
  });

  it("counts a key record that is not complete as a stored key, and gives none of it", async () => {
    const answer = await activate({ apiKey: { ciphertext: "sealed-bytes" } }).surface.readStoredSettings();
    expect(answer.keyStored).toBe(true);
    expect(JSON.stringify(answer)).not.toContain("sealed-bytes");
  });

  it("counts a key that the connection service holds", async () => {
    const answer = await activate(null, { servicePointer: true }).surface.readStoredSettings();
    expect(answer).toStrictEqual({ keyStored: true });
  });
});
