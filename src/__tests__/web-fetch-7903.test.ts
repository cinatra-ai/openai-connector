/**
 * cinatra-ai/cinatra#7903: the tool `web_fetch` opens the page at a given address.
 * OpenAI opens a page with its web search, so the tool goes out as `web_search`,
 * once for a call that offers both, and a model that cannot open a page is refused.
 * The real adapter runs; the SDK is mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmTool } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

const { responsesCreate } = vi.hoisted(() => ({ responsesCreate: vi.fn() }));
vi.mock("openai", () => ({
  default: class {
    responses = { create: responsesCreate };
  },
}));
vi.mock("../index", () => ({ writeOpenAILogFile: vi.fn(async () => {}) }));

import { createOpenAIProviderAdapter } from "../adapter/openai-adapter";

const WEB_FETCH = { type: "web_fetch" } as unknown as LlmTool;
const WEB_SEARCH: LlmTool = { type: "web_search" };
const LOOKUP: LlmTool = { name: "lookup", description: "d", parameters: { type: "object", properties: {} }, execute: async () => "ok" };

const adapter = () => createOpenAIProviderAdapter({ apiKey: "test-key", defaultModel: "gpt-6.3-astra" } as never);
const call = (tools: LlmTool[], model?: string) => adapter().generate({ system: "s", prompt: "p", tools, model });
const sentTools = () => (responsesCreate.mock.calls[0]![0] as { tools?: unknown }).tools;

beforeEach(() => {
  responsesCreate.mockReset();
  responsesCreate.mockResolvedValue({
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
    output_text: "done",
  });
});

describe("the tool web_fetch", () => {
  it("is stated by the adapter", () => {
    expect((adapter() as { webFetch?: true }).webFetch).toBe(true);
  });

  it("goes out as OpenAI's web search", async () => {
    await call([WEB_FETCH]);
    expect(sentTools()).toEqual([{ type: "web_search" }]);
  });

  it("goes out once beside web_search, and leaves the other tools as they were", async () => {
    await call([WEB_SEARCH, WEB_FETCH, LOOKUP]);
    expect(sentTools()).toMatchObject([{ type: "web_search" }, { type: "function", name: "lookup" }]);
    expect(sentTools()).toHaveLength(2);
  });

  it("is refused with a sentence for a model that does not think, before any request", async () => {
    await expect(call([WEB_FETCH], "gpt-4o")).rejects.toMatchObject({
      code: "web_fetch_unavailable",
      message: 'The model "gpt-4o" cannot open a web page. Choose a GPT-5 model or a newer one.',
    });
    expect(responsesCreate).not.toHaveBeenCalled();
  });

  it("refuses a tool of an unknown kind before any request, beside a function too", async () => {
    const future = { type: "future_tool" } as unknown as LlmTool;
    for (const tools of [[future], [LOOKUP, future]]) {
      await expect(call(tools)).rejects.toThrow('OpenAI cannot use a tool of the kind "future_tool".');
    }
    expect(responsesCreate).not.toHaveBeenCalled();
  });

  it("sends a function that names its kind", async () => {
    await call([{ ...LOOKUP, type: "function" } as LlmTool]);
    expect(sentTools()).toMatchObject([{ type: "function", name: "lookup" }]);
  });

  it("changes nothing for a call that offers web_search alone", async () => {
    await call([WEB_SEARCH], "gpt-4o");
    expect(sentTools()).toEqual([{ type: "web_search" }]);
  });
});
