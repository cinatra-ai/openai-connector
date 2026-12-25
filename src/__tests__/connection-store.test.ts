import { afterEach, expect, it, vi } from "vitest";
import {
  clearOpenAIConnection,
  readOpenAIConnection,
  updateOpenAIConnection,
  updateOpenAILoggingEnabled,
} from "../connection-store";
import { _resetOpenAIDepsForTests } from "../deps";
import { register } from "../register";

vi.mock("next/navigation", () => ({
  redirect(url: string) {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

const aad = "@cinatra-ai/openai-connector:apiKey";

function activate(development = false) {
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
    "@cinatra-ai/host:notifications": { create: async () => {} },
    "nango-system": { isNangoConfigured: () => false },
  };
  let save!: (input: unknown) => Promise<unknown>;
  let surface!: { getConfiguredAPIKey(): Promise<string | null> };
  register({
    capabilities: {
      resolveProviders: (id: string) => services[id] ? [{ impl: services[id] }] : [],
      registerProvider(id: string, provider: { impl: typeof surface }) {
        if (id === "llm-provider-surface") surface = provider.impl;
      },
    },
    logger: {},
    ui: {
      registerAction(action: { id: string; handler: typeof save }) {
        if (action.id === "saveConnection") save = action.handler;
      },
    },
  } as never);
  return { rows, write, keys, encryptSecret, decryptSecret, save, surface };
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

it.each([
  [true, undefined],
  [false, undefined],
  [true, ""],
])("keeps the seal untouched when readable is %s and the given key is %j", (readable, apiKey) => {
  const { rows, keys, encryptSecret, decryptSecret } = activate();
  updateOpenAIConnection({ apiKey: "fake", defaultModel: "old" });
  if (!readable) keys.clear();
  const prior = rows.get("openai");
  if (!prior || typeof prior !== "object") throw new Error("Missing row");
  rows.set("openai", { ...prior, projectId: "fresh", lastValidatedAt: "old" });
  updateOpenAIConnection({ apiKey, defaultModel: "", projectId: undefined });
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
    ...preferences, apiKey: "fake", projectId: "p", organizationId: "o", availableModels: ["chosen"],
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

it("propagates sealing failure without writing anything", () => {
  const { encryptSecret, write } = activate();
  encryptSecret.mockImplementationOnce(() => { throw new Error("missing instance key"); });
  expect(() => updateOpenAIConnection({ apiKey: "fake" })).toThrow("missing instance key");
  expect(write).not.toHaveBeenCalled();
});
