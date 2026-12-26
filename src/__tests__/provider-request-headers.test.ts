// cinatra#6784: a request to OpenAI carries only the headers OpenAI needs.
//
// The host may offer the instance's own MCP client as a host service whose
// `buildHeaders()` returns the client id and the client SECRET. This suite
// activates the connector through `register(ctx)` with that service present,
// drives every request kind the connector sends with its own header builder,
// and pins the EXACT header names that reach `fetch`. A header added later
// fails here, whatever its name and wherever it comes from.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { register } from "../register";
import { _resetOpenAIDepsForTests } from "../deps";
import { executeOpenAIResponsesRequest, listAvailableOpenAIModels } from "../index";

const SELF_CLIENT_SECRET = "self-client-secret-canary";

type StoredRow = { apiKey: string; organizationId?: string; projectId?: string };

function activate(row: StoredRow) {
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:mcp-self-client": {
      buildHeaders: () => ({
        "X-Cinatra-MCP-Client-Id": "self-client-id",
        "X-Cinatra-MCP-Client-Secret": SELF_CLIENT_SECRET,
        "X-Cinatra-MCP-Server-Url": "https://instance.example/api/mcp",
        "X-Cinatra-MCP-Client-Scope": "mcp",
      }),
    },
    "@cinatra-ai/host:connector-config": {
      read: () => null,
    },
    "@cinatra-ai/host:runtime-mode": { isDevelopment: () => false },
    "nango-system": {
      isNangoConfigured: () => true,
      getPrimarySavedNangoConnection: () => ({ providerConfigKey: "p", connectionId: "workspace", metadata: { projectId: row.projectId, organizationId: row.organizationId } }),
      getNangoCredentials: async () => ({ apiKey: row.apiKey }),
    },
  };
  register({
    capabilities: {
      registerProvider: () => {},
      resolveProviders: (capability: string) =>
        services[capability] === undefined
          ? []
          : [{ packageName: "@cinatra-ai/host", impl: services[capability] }],
    },
    ui: {
      registerSetupSurface: () => {},
      registerSettingsSurface: () => {},
      registerAction: () => {},
    },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  } as never);
}

const fetchMock = vi.fn(
  async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ data: [{ id: "gpt-6.3-astra" }] })),
);

/** The one request sent: its URL and its sorted lower-case header names. */
function sentRequest() {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  return { url, names: [...new Headers(init.headers).keys()].sort() };
}

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  _resetOpenAIDepsForTests();
});

describe("headers sent to OpenAI while the host offers the instance's MCP client", () => {
  const scoped = { apiKey: "sk-test", organizationId: "org_1", projectId: "proj_1" };
  const unscoped = { apiKey: "sk-test" };

  it.each([
    ["scoped", scoped, ["authorization", "openai-organization", "openai-project"]],
    ["unscoped", unscoped, ["authorization"]],
  ])("the model list request, %s connection", async (_label, row, names) => {
    activate(row);
    await listAvailableOpenAIModels({});
    expect(sentRequest()).toEqual({ url: "https://api.openai.com/v1/models", names });
  });

  it.each([
    ["scoped", scoped, ["authorization", "content-type", "openai-organization", "openai-project"]],
    ["unscoped", unscoped, ["authorization", "content-type"]],
  ])("the responses request, %s connection", async (_label, row, names) => {
    activate(row);
    await executeOpenAIResponsesRequest({ requestBody: { model: "gpt-5.5", input: "hi" } });
    expect(sentRequest()).toEqual({ url: "https://api.openai.com/v1/responses", names });
  });
});
