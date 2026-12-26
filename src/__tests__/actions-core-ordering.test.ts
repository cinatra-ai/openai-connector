// saveConnection ORDERING (finding 1, highest-risk behaviour change): the
// credential is validated against the real OpenAI API BEFORE it is persisted, so
//   - a validation failure PREVENTS the Nango sync (and the DB write);
//   - on success the Nango pointer is committed (sync) BEFORE the DB update.
// This closes the "validates AFTER syncing to Nango" hole where an invalid /
// unverifiable credential could leave a readable pointer behind.

import { beforeEach, describe, expect, it, vi } from "vitest";

const idx = vi.hoisted(() => ({
  listAvailableOpenAIModels: vi.fn(async () => ["gpt-5.5"]),
  syncOpenAIConnectionToNango: vi.fn(async () => {}),
  getConfiguredOpenAIConnection: vi.fn(async () => ({ apiKey: "sk-live", defaultModel: "gpt-5.5" })),
  getDefaultOpenAIServiceTier: vi.fn(() => "default"),
  clearOpenAIConnectionFromNango: vi.fn(async () => {}),
}));

vi.mock("../index", () => idx);

// Next's redirect() throws a NEXT_REDIRECT; model it as a throw carrying the URL
// so the test can classify success vs error redirects.
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { redirectUrl: url });
  },
}));

import { makeOpenAIConnectionActions } from "../actions-core";
import {
  registerOpenAIConnector,
  _resetOpenAIDepsForTests,
  type OpenAIConnectorDeps,
} from "../deps";

const updateOpenAIConnection = vi.hoisted(() => vi.fn());
vi.mock("../connection-store", () => ({
  readOpenAIConnection: () => stored,
  updateOpenAIConnection,
}));
const createNotification = vi.fn(async () => {});
let stored: { projectId?: string };

function formData(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const actions = makeOpenAIConnectionActions(async () => {}); // manage gate passes

beforeEach(() => {
  vi.clearAllMocks();
  _resetOpenAIDepsForTests();
  stored = {};
  registerOpenAIConnector({ createNotification } as unknown as OpenAIConnectorDeps);
});

describe("saveConnection — validate-before-persist ordering", () => {
  it("a real-API validation failure prevents the Nango sync AND the DB write", async () => {
    idx.listAvailableOpenAIModels.mockRejectedValueOnce(new Error("invalid key"));
    await expect(actions.saveConnection(formData({ apiKey: "sk-bad" }))).rejects.toMatchObject({
      redirectUrl: expect.stringContaining("error="),
    });
    expect(idx.syncOpenAIConnectionToNango).not.toHaveBeenCalled();
    expect(updateOpenAIConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["the page of the providers, with its window open", {}, "/configuration/llm", { modal: "openai" }],
    ["the setup", { redirectTo: "/setup/ai" }, "/setup/ai", {}],
  ])("a refused save returns to %s, and the address carries the reason", async (_case, fields, pathname, kept) => {
    idx.listAvailableOpenAIModels.mockRejectedValueOnce(new Error("invalid key"));
    const refused = await actions.saveConnection(formData({ apiKey: "sk-bad", ...fields })).catch((error) => error);
    const address = new URL(refused.redirectUrl, "https://cinatra.example");
    expect(address.pathname).toBe(pathname);
    expect(Object.fromEntries(address.searchParams)).toEqual({
      ...kept,
      error: "Unable to validate the OpenAI API connection.",
    });
  });

  it("redirects with only the generic sentence when the service quotes the key", async () => {
    idx.syncOpenAIConnectionToNango.mockRejectedValueOnce(new Error("Service rejected sk-private"));
    const message = "The connection service did not accept the credential copy.";
    await expect(actions.saveConnection(formData({ apiKey: "sk-private" }))).rejects.toMatchObject({
      redirectUrl: `/configuration/llm?modal=openai&error=${encodeURIComponent(message)}`,
    });
    expect(updateOpenAIConnection).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
    expect(idx.clearOpenAIConnectionFromNango).not.toHaveBeenCalled();
  });

  it("a new key that the connection service has taken is saved whole, also when another person saved meanwhile", async () => {
    idx.syncOpenAIConnectionToNango.mockImplementationOnce(async () => {
      stored = { projectId: "proj_2" };
    });
    await expect(actions.saveConnection(formData({ apiKey: "sk-x", projectId: "proj_1" }))).rejects.toMatchObject({
      redirectUrl: "/configuration/llm",
    });
    expect(updateOpenAIConnection).toHaveBeenCalledWith(expect.objectContaining({
      projectId: "proj_1",
    }));
  });

  it("on success, validation runs first, the Nango pointer is committed BEFORE the DB update", async () => {
    idx.listAvailableOpenAIModels.mockResolvedValueOnce(["gpt-5.5"]);
    idx.syncOpenAIConnectionToNango.mockResolvedValueOnce(undefined);
    await expect(actions.saveConnection(formData({ apiKey: "sk-good" }))).rejects.toMatchObject({
      redirectUrl: "/configuration/llm",
    });
    expect(idx.listAvailableOpenAIModels).toHaveBeenCalledTimes(1);
    expect(idx.syncOpenAIConnectionToNango).toHaveBeenCalledTimes(1);
    expect(updateOpenAIConnection).toHaveBeenCalledTimes(1);
    expect(idx.getConfiguredOpenAIConnection).toHaveBeenNthCalledWith(1, undefined, { forceRefresh: true });
    expect(idx.getConfiguredOpenAIConnection).toHaveBeenNthCalledWith(2, undefined, { forceRefresh: true });
    expect(idx.getConfiguredOpenAIConnection.mock.invocationCallOrder[0]).toBeLessThan(
      idx.listAvailableOpenAIModels.mock.invocationCallOrder[0],
    );
    expect(idx.getConfiguredOpenAIConnection.mock.invocationCallOrder[1]).toBeLessThan(
      idx.syncOpenAIConnectionToNango.mock.invocationCallOrder[0],
    );
    // validate -> sync -> DB update
    expect(idx.listAvailableOpenAIModels.mock.invocationCallOrder[0]).toBeLessThan(
      idx.syncOpenAIConnectionToNango.mock.invocationCallOrder[0],
    );
    expect(idx.syncOpenAIConnectionToNango.mock.invocationCallOrder[0]).toBeLessThan(
      updateOpenAIConnection.mock.invocationCallOrder[0],
    );
  });
});
