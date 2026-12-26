import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getConfiguredOpenAIConnection, syncOpenAIConnectionToNango } from "../index";
import {
  registerOpenAIConnector,
  _resetOpenAIDepsForTests,
  type OpenAIConnectorDeps,
} from "../deps";

const PCK = "cinatra-openai";
const CID = "workspace";

type SavedConn = { providerConfigKey: string; connectionId: string; displayName?: string } | null;

function makeDeps(opts: {
  configured?: boolean;
  savedConnection?: SavedConn;
  credentials?: unknown; // what getCredentials returns (readback + read)
  dbRow?: Record<string, unknown> | null;
}) {
  let savedConnection: SavedConn = opts.savedConnection ?? null;
  const dbRow = opts.dbRow ?? null;

  const nango = {
    isConfigured: vi.fn(() => opts.configured ?? true),
    getStatus: vi.fn(() => ({ status: "connected" as const, detail: "" })),
    getFrontendConfig: vi.fn(() => ({})),
    getPrimarySavedConnection: vi.fn((_key: "openai") => savedConnection),
    getCredentials: vi.fn(async (_pck: string, _cid: string, _opts?: { forceRefresh?: boolean }) =>
      opts.credentials ?? null,
    ),
    saveConnectionRecord: vi.fn(
      async (_key: "openai", record: { connectionId: string; providerConfigKey: string }) => {
        savedConnection = { providerConfigKey: record.providerConfigKey, connectionId: record.connectionId };
      },
    ),
    ensureIntegration: vi.fn(async () => ({})),
    importConnection: vi.fn(async (_input: Record<string, unknown>) => ({})),
    deleteConnection: vi.fn(async () => {}),
    clearConnectionRecords: vi.fn(async () => { savedConnection = null; }),
    deleteConnectionStrict: vi.fn(async () => {}),
    removeConnectionRecord: vi.fn(async (_key: "openai", id: string) => {
      if (savedConnection?.connectionId === id) savedConnection = null;
    }),
    providerConfigKeys: { openai: PCK },
    connectionIds: { openai: CID },
  };

  const deps = {
    readConnectorConfigFromDatabase: vi.fn(() =>
      dbRow?.apiKey ? { ...dbRow, apiKey: { ciphertext: "sealed", iv: "iv" } } : dbRow,
    ),
    decryptSecret: vi.fn(() => dbRow?.apiKey),
    isAppDevelopmentMode: vi.fn(() => false),
    nango,
  } as unknown as OpenAIConnectorDeps;

  registerOpenAIConnector(deps);
  return { deps, nango };
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetOpenAIDepsForTests();
});
afterEach(() => {
  _resetOpenAIDepsForTests();
});

describe("syncOpenAIConnectionToNango — verify-before-persist (finding 1)", () => {
  it("imports without a pointer and returns the verified record to the save", async () => {
    const { nango } = makeDeps({ credentials: { apiKey: "sk-new" } });
    const record = await syncOpenAIConnectionToNango({ apiKey: "  sk-new  ", projectId: "proj_1" });
    expect(record).toEqual({
      connectionId: CID,
      providerConfigKey: PCK,
      metadata: { copyId: expect.stringMatching(/^[0-9a-f-]{36}$/), projectId: "proj_1", organizationId: null },
    });
    expect(nango.importConnection).toHaveBeenCalledWith({
      ...(record ?? {}), credentials: { type: "API_KEY", apiKey: "sk-new" },
    });
    expect(nango.getCredentials).toHaveBeenCalledWith(PCK, nango.importConnection.mock.calls[0][0].connectionId, { forceRefresh: true });
    expect(nango.saveConnectionRecord).not.toHaveBeenCalled();
  });

  it.each(["mismatch", "read error", "rotation", "delete error"])(
    "discards only the unverified import on %s", async failure => {
      const previous = failure === "rotation" || failure === "delete error"
        ? { providerConfigKey: PCK, connectionId: "old" } : null;
      const { nango } = makeDeps({
        savedConnection: previous, dbRow: { copyId: "old" }, credentials: { apiKey: "old-key" },
      });
      if (failure === "read error") nango.getCredentials.mockRejectedValueOnce(new Error("read failed"));
      if (failure === "delete error") nango.deleteConnectionStrict.mockRejectedValueOnce(new Error("delete failed"));
      await expect(syncOpenAIConnectionToNango({ apiKey: "sk-new" })).rejects.toThrow(
        /^Nango credential verification failed: the readback value did not match the saved credential\.$/,
      );
      const id = nango.importConnection.mock.calls[0][0].connectionId;
      expect(id).toBe(CID);
      expect(nango.deleteConnectionStrict).toHaveBeenCalledWith(PCK, id);
      expect(nango.saveConnectionRecord).not.toHaveBeenCalled();
      expect(nango.getPrimarySavedConnection("openai")).toEqual(previous);
      expect((await getConfiguredOpenAIConnection())?.apiKey).toBe(previous ? "old-key" : undefined);
    },
  );

  it("rejects a blank key before importing anything", async () => {
    const { nango } = makeDeps({ configured: true });
    await expect(syncOpenAIConnectionToNango({ apiKey: "   " })).rejects.toThrow(/Enter an OpenAI API key/i);
    expect(nango.importConnection).not.toHaveBeenCalled();
  });
});

describe("getConfiguredOpenAIConnection — pointer-gated read (finding 1)", () => {
  it("returns null when Nango is configured but there is NO saved pointer and no DB key — and never reads a credential", async () => {
    const { nango } = makeDeps({
      configured: true,
      savedConnection: null,
      // A credential is present at the deterministic keys, but with no pointer
      // it must NOT be read/returned (the removed deterministic fallback).
      credentials: { apiKey: "sk-must-not-read" },
      dbRow: null,
    });
    await expect(getConfiguredOpenAIConnection()).resolves.toBeNull();
    expect(nango.getCredentials).not.toHaveBeenCalled();
  });

  it("uses the dialog pointer without a copyId over the stored key", async () => {
    const { nango } = makeDeps({
      configured: true,
      savedConnection: { providerConfigKey: "pck-1", connectionId: "cid-1" },
      dbRow: { apiKey: "sk-db", copyId: "different" },
      credentials: { apiKey: "sk-live" },
    });
    await expect(getConfiguredOpenAIConnection()).resolves.toMatchObject({ apiKey: "sk-live" });
    expect(nango.getCredentials).toHaveBeenCalledWith("pck-1", "cid-1", undefined);
  });

  it("retries only once when the dialog pointer keeps changing and the row has no key", async () => {
    const { nango } = makeDeps({ credentials: { apiKey: "unpaired" } });
    let id = 0;
    nango.getPrimarySavedConnection.mockImplementation(() => ({
      providerConfigKey: PCK, connectionId: String(++id),
    }));
    await expect(getConfiguredOpenAIConnection()).resolves.toBeNull();
    expect(nango.getCredentials).toHaveBeenCalledTimes(2);
  });

  it("falls back to the validated DB-stored key when there is no Nango pointer", async () => {
    makeDeps({ configured: true, savedConnection: null, dbRow: { apiKey: "sk-db" } });
    await expect(getConfiguredOpenAIConnection()).resolves.toMatchObject({ apiKey: "sk-db" });
  });
});
