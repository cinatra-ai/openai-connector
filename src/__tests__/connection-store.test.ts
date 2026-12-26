import { afterEach, expect, it, vi } from "vitest";
import {
  clearOpenAIConnection,
  readOpenAIConnection,
  updateOpenAIConnection,
  updateOpenAILoggingEnabled,
} from "../connection-store";
import { _resetOpenAIDepsForTests } from "../deps";
import { connectionService } from "./connection-service";
import { getConfiguredOpenAIConnection, getOpenAIDeps } from "../index";
import { register } from "../register";

vi.mock("next/navigation", () => ({
  redirect(url: string) {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

const aad = "@cinatra-ai/openai-connector:apiKey";

function activate(development = false) {
  const service = connectionService();
  const models = () => Response.json({ data: [{ id: "gpt-6.3-astra" }] });
  const fetchModels = vi.fn(async () => models());
  vi.stubGlobal("fetch", fetchModels);
  const notify = vi.fn(async () => {});
  const capture = vi.fn(async () => {});
  const rows = new Map<string, unknown>();

  const decryptSecret = vi.fn(({ ciphertext, iv }: { ciphertext: string; iv: string }, context?: string) => {
    const key = ciphertext;
    if (!key || context !== aad || iv !== "iv") throw new Error("Cannot decrypt");
    return key;
  });
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": {
      read: (id: string, fallback: unknown) => rows.get(id) ?? fallback,
      write: (id: string, value: unknown) => rows.set(id, value),
    },
    "@cinatra-ai/host:secrets-codec": { decryptSecret },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => development },
    "@cinatra-ai/host:extension-action-guard": { require: async () => {} },
    "@cinatra-ai/host:notifications": { create: notify },
    "nango-system": service,
  };
  const actions: Record<string, (input: unknown) => Promise<unknown>> = {};
  register({
    capabilities: {
      resolveProviders: (id: string) => services[id] ? [{ impl: services[id] }] : [],
      registerProvider() {},
    },
    logger: { capture },
    ui: {
      registerAction(action: { id: string; handler: (input: unknown) => Promise<unknown> }) {
        actions[action.id] = action.handler;
      },
    },
  } as never);
  const primary = () => getOpenAIDeps().nango.getPrimarySavedConnection("openai");
  return {
    rows, notify, capture, decryptSecret, service, primary, fetchModels, models,
    save: actions.saveConnection, clear: actions.clearConnection,
  };
}

afterEach(() => {
  _resetOpenAIDepsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("clears credentials and validation while keeping preferences", () => {
  const { rows } = activate();
  const preferences = {
    defaultModel: "chosen", serviceTier: "priority", loggingEnabled: true, promptCachingEnabled: false,
  } as const;
  rows.set("openai", {
    ...preferences, apiKey: { ciphertext: "fake", iv: "iv" }, lastValidatedAt: "then", projectId: "p", organizationId: "o", availableModels: ["chosen"],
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

const oldKey = "sk-private-old";
const newKey = "sk-private-new";
const saved = { banner: "saved" };
const failure = "The OpenAI key was not saved. Check the connection service and try again.";
const refused = { banner: "error", error: failure, message: failure };

it("reads only through a saved connection or a readable row key", async () => {
  const { rows, service } = activate();
  service.copies.set("provider/workspace", "unreferenced");
  expect(await getConfiguredOpenAIConnection()).toBeNull();
  rows.set("openai", { apiKey: { ciphertext: oldKey, iv: "iv" } });
  expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(oldKey);
  service.seed(newKey);
  expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(newKey);
});

it("stores the first key in the service and the scope in settings", async () => {
  const { save, primary, rows, service, notify } = activate();
  const scope = { projectId: "project", organizationId: "org" };
  expect(await save({ apiKey: newKey, ...scope })).toEqual(saved);
  expect(primary()).toEqual({ providerConfigKey: "provider", connectionId: expect.stringMatching(/^cinatra-openai-[a-f0-9-]{36}$/) });
  expect([...service.copies.values()]).toEqual([newKey]);
  expect(await getConfiguredOpenAIConnection()).toMatchObject({ apiKey: newKey, ...scope });
  expect(rows.get("openai")).toMatchObject(scope);
  expect(rows.get("openai")).not.toHaveProperty("apiKey");
  expect(notify.mock.calls).toEqual([[expect.objectContaining({ kind: "success" })]]);
  expect(JSON.stringify(notify.mock.calls)).not.toContain(newKey);
});

it("replaces the old connection under its original provider and removes the row key", async () => {
  const { save, primary, rows, service } = activate();
  const old = service.seed(oldKey);
  rows.set("openai", { apiKey: { ciphertext: oldKey, iv: "iv" } });
  expect(await save({ apiKey: newKey })).toEqual(saved);
  expect(primary()?.connectionId).not.toBe(old.connectionId);
  expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(newKey);
  expect([...service.copies.values()]).toEqual([newKey]);
  expect(rows.get("openai")).not.toHaveProperty("apiKey");
});

it.each(["ensure", "before import", "after import"])("keeps the previous connection on failure %s", async failureAt => {
  const { save, primary, rows, service, notify, capture } = activate();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const old = service.seed(oldKey);
  service.failure = failureAt;
  expect(await save({ apiKey: newKey })).toEqual(refused);
  expect(primary()).toEqual(old);
  expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(oldKey);
  expect([...service.copies.values()]).toEqual([oldKey]);
  expect(rows.size).toBe(0);
  expect([notify.mock.calls, capture.mock.calls, warn.mock.calls]).toEqual([[], [], []]);
});

it.each([
  ["before record", oldKey],
  ["after record", newKey],
])("keeps both keys usable on failure %s", async (failureAt, expected) => {
  const { save, rows, service } = activate();
  service.seed(oldKey);
  service.failure = failureAt;
  expect(await save({ apiKey: newKey })).toEqual(refused);
  expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(expected);
  expect([...service.copies.values()]).toEqual([oldKey, newKey]);
  expect(rows.size).toBe(0);
});

it("saves nothing without a configured service", async () => {
  const { save, rows, primary, service } = activate();
  service.configured = false;
  expect(await save({ apiKey: newKey })).toEqual(refused);
  expect(primary()).toBeNull();
  expect(service.copies.size).toBe(0);
  expect(rows.size).toBe(0);
  expect(await getConfiguredOpenAIConnection()).toBeNull();
});

it("warns once without private details if the previous connection remains", async () => {
  const { save, service, notify } = activate();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  service.seed(oldKey);
  service.failure = "delete";
  expect(await save({ apiKey: newKey })).toEqual(saved);
  expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(newKey);
  expect([...service.copies.values()]).toEqual([oldKey, newKey]);
  expect(warn.mock.calls).toEqual([["Could not remove an unused OpenAI connection."]]);
  expect(JSON.stringify(notify.mock.calls)).not.toMatch(/sk-private|[a-f0-9-]{36}/);
});

it("changes only settings when the key is blank", async () => {
  const { save, rows, primary, service } = activate();
  const old = service.seed(oldKey);
  rows.set("openai", { apiKey: { ciphertext: "stale", iv: "iv" } });
  expect(await save({ apiKey: " ", projectId: "changed" })).toEqual(saved);
  expect(primary()).toEqual(old);
  expect([...service.copies.values()]).toEqual([oldKey]);
  expect(rows.get("openai")).toMatchObject({ projectId: "changed" });
  expect(rows.get("openai")).not.toHaveProperty("apiKey");
  expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(oldKey);
});

it("refuses a blank key without a saved connection and changes nothing", async () => {
  const { save, rows } = activate();
  const row = { apiKey: { ciphertext: oldKey, iv: "iv" } };
  rows.set("openai", row);
  expect(await save({ apiKey: "", projectId: "changed" })).toMatchObject({ banner: "error", message: "OpenAI is not connected." });
  expect(rows.get("openai")).toEqual(row);
});

it.each(["save", "disconnect", "settings during save"])("refuses a stale change after another %s", async change => {
  const { save, clear, rows, primary, service, fetchModels, models } = activate();
  service.seed(oldKey);
  const disconnect = change === "disconnect";
  const otherKey = "sk-private-other";
  const settingsOnly = change === "settings during save";
  let signal!: () => void;
  const started = new Promise<void>(resolve => { signal = resolve; });
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  if (settingsOnly) {
    fetchModels.mockImplementationOnce(async () => {
      signal();
      await paused;
      return models();
    });
  } else {
    const importConnection = service.importNangoConnection;
    service.importNangoConnection = async input => {
      await importConnection(input);
      if (input.credentials.apiKey === newKey) {
        signal();
        await paused;
      }
    };
  }
  const pending = save({ apiKey: settingsOnly ? "" : newKey, projectId: "ours" });
  await started;
  if (disconnect) expect(await clear({})).toEqual({ banner: "cleared" });
  else expect(await save({ apiKey: otherKey })).toEqual(saved);
  const other = primary();
  const row = rows.get("openai");
  resume();
  expect(await pending).toMatchObject({ banner: "error", message: expect.stringContaining("changed meanwhile") });
  expect(primary()).toEqual(other);
  expect(rows.get("openai")).toEqual(row);
  expect([...service.copies.values()]).toEqual(disconnect ? [] : [otherKey]);
  expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(disconnect ? undefined : otherKey);
});

it("keeps a key out of the model refusal, notifications and logs", async () => {
  const { save, service, notify, capture, rows } = activate();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = await save({ apiKey: newKey, defaultModel: newKey });
  expect(result).toMatchObject({ banner: "error", message: expect.stringContaining("does not list") });
  expect(JSON.stringify(result)).not.toContain(newKey);
  expect([notify.mock.calls, capture.mock.calls, warn.mock.calls]).toEqual([[], [], []]);
  expect(service.copies.size).toBe(0);
  expect(rows.size).toBe(0);
});
