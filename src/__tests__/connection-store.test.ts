import { afterEach, expect, it, vi } from "vitest";
import {
  clearOpenAIConnection,
  readOpenAIConnection,
  updateOpenAIConnection,
  updateOpenAILoggingEnabled,
} from "../connection-store";
import { _resetOpenAIDepsForTests } from "../deps";
import { executeOpenAIResponsesRequest } from "../index";
import { register } from "../register";

vi.mock("next/navigation", () => ({
  redirect(url: string) {
    throw Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;${url};307;` });
  },
}));

function activate(development = false, nango: object = { isNangoConfigured: () => false }) {
  const fetch = vi.fn(async (url: string, _init: RequestInit) =>
    url.endsWith("/models") ? Response.json({ data: [{ id: "gpt-6.3-astra" }] }) : Response.json({ output: [] }),
  );
  vi.stubGlobal("fetch", fetch);
  async function requestAuthorization() {
    fetch.mockClear();
    const response = await executeOpenAIResponsesRequest({ requestBody: {} });
    if (!response) {
      expect(fetch).not.toHaveBeenCalled();
      return null;
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    return new Headers(fetch.mock.calls[0][1].headers).get("Authorization");
  }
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
  return { rows, write, notify, capture, save, clear, surface, requestAuthorization };
}

afterEach(() => {
  _resetOpenAIDepsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const newKey = "sk-rotationMarker-secretSuffix";

function rotation(connected = true) {
  let serviceKey = connected ? "old-key" : "";
  const pointer = { providerConfigKey: "cinatra-openai", connectionId: "workspace" };
  const nango = {
    isNangoConfigured: vi.fn(() => true),
    providerConfigKeys: { openai: pointer.providerConfigKey },
    connectionIds: { openai: pointer.connectionId },
    getPrimarySavedNangoConnection: vi.fn(() => connected ? pointer : null),
    getNangoCredentials: vi.fn(async () => ({ apiKey: serviceKey })),
    ensureNangoIntegration: vi.fn(async () => ({})),
    importNangoConnection: vi.fn(async ({ credentials }: { credentials: { apiKey: string } }) => {
      serviceKey = credentials.apiKey;
    }),
    saveNangoConnectionRecord: vi.fn(async () => { connected = true; }),
    clearNangoConnectionRecords: vi.fn(async () => { connected = false; }),
    deleteNangoConnection: vi.fn(async () => { serviceKey = ""; }),
  };
  const host = activate(false, nango);
  if (connected) host.rows.set("openai", {
    projectId: "old-project", defaultModel: "old-model",
    availableModels: ["old-model"], lastValidatedAt: "then", serviceTier: "flex",
  });
  const save = (apiKey = newKey, projectId = "new-project") => host.save({ apiKey, projectId });
  return { ...host, save, nango };
}

async function heldRotation() {
  const host = rotation();
  let signalRead!: () => void;
  let release!: () => void;
  const reading = new Promise<void>(resolve => { signalRead = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  // Hold the save after verification, before the row is written.
  host.nango.saveNangoConnectionRecord.mockImplementationOnce(async () => {
    signalRead();
    await released;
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
  expect(readOpenAIConnection()?.projectId).toBe("new-project");
  expect(b).toMatchObject({ banner: "error", error: expect.stringMatching(/changed or disconnected meanwhile/) });
});

it("allows the next save after an import fails", async () => {
  const { save, nango, surface } = rotation();
  nango.importNangoConnection.mockRejectedValueOnce(new Error("offline"));
  const [a, b] = await Promise.all([save(), save("other-key", "other-project")]);
  expect(a).toMatchObject({ banner: "error" });
  expect(b).toEqual({ banner: "saved" });
  expect(await surface.getConfiguredAPIKey()).toBe("other-key");
  expect(readOpenAIConnection()?.projectId).toBe("other-project");
});

it("disconnects after a pending rotation", async () => {
  const { first, release, clear, nango, rows, requestAuthorization } = await heldRotation();
  const disconnect = clear({});
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  expect(await Promise.all([first, disconnect])).toEqual([{ banner: "saved" }, { banner: "cleared" }]);
  expect(await nango.getNangoCredentials()).toEqual({ apiKey: "" });
  expect(rows.get("openai")).not.toHaveProperty("apiKey");
  expect(await requestAuthorization()).toBeNull();
});

it("drops a timed out save and keeps later changes behind the running save", async () => {
  vi.useFakeTimers();
  try {
    const { first, release, save, clear, write, nango } = await heldRotation();
    // It finds its own key and project after the first save, so it would be written if it still ran.
    let outcome: unknown;
    const second = save("").then(result => { outcome = result; });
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
    expect(readOpenAIConnection()).not.toHaveProperty("apiKey");
    expect(await save()).toEqual({ banner: "saved" });
  } finally {
    vi.useRealTimers();
  }
});

it("uses the service after first save, rotation and blank submission, keeping every settings write key-free", async () => {
  const { save, write, nango, surface, requestAuthorization } = rotation(false);
  for (const [input, expected] of [["first-key", "first-key"], [newKey, newKey], ["", newKey]]) {
    expect(await save(input)).toEqual({ banner: "saved" });
    expect(await surface.getConfiguredAPIKey()).toBe(expected);
    expect(await requestAuthorization()).toBe(`Bearer ${expected}`);
  }
  expect(nango.importNangoConnection).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledTimes(3);
  for (const [id, settings] of write.mock.calls) {
    expect(id).toBe("openai");
    expect(settings).not.toHaveProperty("apiKey");
    expect(JSON.stringify(settings)).not.toMatch(/first-key|rotationMarker/);
  }
});

it("does not ask the service for the former key when a new one is saved", async () => {
  const { save, nango, requestAuthorization } = rotation();
  // The service cannot be read until the new key is there.
  nango.getNangoCredentials.mockRejectedValue(new Error("Cannot read old-key"));
  nango.importNangoConnection.mockImplementationOnce(async ({ credentials }) => {
    expect(nango.getNangoCredentials).not.toHaveBeenCalled();
    nango.getNangoCredentials.mockResolvedValue(credentials);
  });
  expect(await save()).toEqual({ banner: "saved" });
  expect(await requestAuthorization()).toBe(`Bearer ${newKey}`);
});

it("refuses a save without a key when another save ended during its first read of the key", async () => {
  const { save, nango, requestAuthorization } = rotation();
  nango.getNangoCredentials.mockImplementationOnce(async () => {
    expect(await save("other-key", "old-project")).toEqual({ banner: "saved" });
    return { apiKey: "other-key" };
  });
  expect(await save("", "new-project")).toMatchObject({
    banner: "error", error: expect.stringMatching(/changed or disconnected meanwhile/),
  });
  expect(readOpenAIConnection()?.projectId).toBe("old-project");
  expect(await requestAuthorization()).toBe("Bearer other-key");
});

it.each([1, 2])("a save without a key shows only our own words when read %i of the key fails", async (read) => {
  const { save, write, nango } = rotation();
  if (read === 2) nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: "old-key" });
  nango.getNangoCredentials.mockRejectedValueOnce(new Error("Cannot read old-key"));
  const message = "Unable to validate the OpenAI API connection.";
  expect(await save("")).toEqual({ banner: "error", error: message, message });
  expect(write).not.toHaveBeenCalled();
});

it("reads the key no more once the service has confirmed the new one", async () => {
  const { save, nango } = rotation();
  let reads = 0;
  nango.saveNangoConnectionRecord.mockImplementationOnce(async () => {
    reads = nango.getNangoCredentials.mock.calls.length;
  });
  expect(await save()).toEqual({ banner: "saved" });
  // Only the check of the import.
  expect(reads).toBe(1);
  expect(nango.getNangoCredentials).toHaveBeenCalledTimes(reads);
  expect(readOpenAIConnection()?.projectId).toBe("new-project");
});

it("saves a confirmed new key together with its project, also when another process writes the settings meanwhile", async () => {
  const { save, nango } = rotation();
  nango.saveNangoConnectionRecord.mockImplementationOnce(async () => {
    updateOpenAIConnection({ projectId: "other-project" });
  });
  expect(await save()).toEqual({ banner: "saved" });
  expect(readOpenAIConnection()?.projectId).toBe("new-project");
});

it.each([
  ["unconfigured", "Configure the connection service first so OpenAI API requests can authenticate.", null],
  ["import", "The connection service did not accept the credential copy.", "Bearer old-key"],
  ["mismatch", "Nango credential verification failed: the readback value did not match the saved credential.", null],
] as const)("refuses a failed save (%s) without writing settings or exposing service text", async (failure, message, key) => {
  const { save, write, nango, notify, capture, requestAuthorization } = rotation();
  const logs = (["debug", "log", "info", "warn", "error"] as const).map(method =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  if (failure === "unconfigured") nango.isNangoConfigured.mockReturnValue(false);
  if (failure === "import") nango.importNangoConnection.mockRejectedValueOnce(new Error(`Rejected ${newKey}`));
  if (failure === "mismatch") {
    nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: "wrong-key" });
  }

  expect(await save()).toEqual({ banner: "error", error: message, message });
  expect(write).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  expect(capture).not.toHaveBeenCalled();
  for (const log of logs) expect(log).not.toHaveBeenCalled();
  expect(nango.deleteNangoConnection).toHaveBeenCalledTimes(failure === "mismatch" ? 2 : 0);
  expect(nango.clearNangoConnectionRecords).toHaveBeenCalledTimes(failure === "mismatch" ? 3 : 0);
  expect(await requestAuthorization()).toBe(key);
});

it("lets no call use an unverified key when both cleanups fail", async () => {
  const { save, write, nango, requestAuthorization } = rotation();
  nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: "wrong-key" });
  nango.deleteNangoConnection.mockRejectedValue(new Error("offline"));
  nango.clearNangoConnectionRecords.mockRejectedValueOnce(new Error("offline"));
  expect(await save()).toMatchObject({ banner: "error", error: expect.stringMatching(/^Nango credential verification failed/) });
  expect(await requestAuthorization()).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it.each(["fails", "hangs"])("says that an unverified key might be used when its mark cannot be cleared (%s)", async (how) => {
  vi.useFakeTimers();
  try {
    const { save, write, nango } = rotation();
    nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: "wrong-key" });
    nango.clearNangoConnectionRecords
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(() => how === "hangs" ? new Promise(() => {}) : Promise.reject(new Error("offline")));
    const saved = save();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await saved).toMatchObject({ banner: "error", error: expect.stringMatching(/might still resolve/) });
    expect(write).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("ignores an old key and drops it on the next settings write", async () => {
  const { rows, surface, requestAuthorization } = activate();
  rows.set("openai", {
    apiKey: { ciphertext: "sealed", iv: "iv" }, projectId: "fresh", defaultModel: "old", lastValidatedAt: "old",
  });
  expect(await surface.getConfiguredAPIKey()).toBeNull();
  expect(await requestAuthorization()).toBeNull();
  expect(readOpenAIConnection()).not.toHaveProperty("apiKey");
  updateOpenAIConnection({ defaultModel: "", projectId: undefined });
  expect(rows.get("openai")).toStrictEqual({
    projectId: "fresh", defaultModel: "", lastValidatedAt: expect.stringMatching(/^\d{4}-/),
  });
});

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
  rows.set("openai", { ...prior, apiKey: { ciphertext: "sealed", iv: "iv" } });
  updateOpenAILoggingEnabled(true);
  expect(rows.get("openai")).toStrictEqual({ ...prior, loggingEnabled: true });
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/full request and response bodies.*local log file/i));
  expect(warn.mock.calls.flat().join(" ")).not.toMatch(/sealed|private/);
  updateOpenAILoggingEnabled(false);
  expect(rows.get("openai")).toStrictEqual({ ...prior, loggingEnabled: false });
  expect(warn).toHaveBeenCalledTimes(1);
});
