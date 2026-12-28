import { afterEach, expect, it, vi } from "vitest";

vi.mock("../index", () => ({ writeOpenAILogFile: vi.fn(async () => {}) }));

import { createOpenAIProviderAdapter } from "../adapter/openai-adapter";

/**
 * A stop while the provider streams (cinatra-ai/cinatra#7836). The SDK is the real one;
 * only the network is replaced, and it breaks off like a real one when it is aborted.
 */
let push: (...events: Array<{ type: string } & Record<string, unknown>>) => void;
let closed = false;
let requests = 0;

afterEach(() => vi.unstubAllGlobals());

async function answer(caller = new AbortController()) {
  closed = false;
  requests = 0;
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    requests += 1;
    if (init?.signal?.aborted) throw init.signal.reason;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (...events) => {
          if (closed) return;
          // One push is one packet.
          controller.enqueue(new TextEncoder().encode(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")));
        };
        init?.signal?.addEventListener("abort", () => {
          closed = true;
          controller.error(init.signal!.reason);
        });
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }));
  const seen: string[] = [];
  const onError = vi.fn();
  order = 0;
  const adapter = createOpenAIProviderAdapter({ apiKey: "test-only" });
  const finished = adapter.stream({
    system: "s",
    messages: [{ role: "user", content: "p" }],
    tools: [{ type: "mcp", serverLabel: "lab", serverUrl: "https://lab.invalid/mcp", headers: {} }],
    signal: caller.signal,
    onTextDelta: (delta) => void seen.push(delta),
    onToolCall: (call) => void seen.push(`call ${call.name}`),
    onToolResult: (output) => void seen.push(`result ${output.result}`),
    onStepStart: () => void seen.push("step"),
    onStepEnd: vi.fn(),
    onError,
  });
  return { caller, seen, onError, finished };
}
/** Lets what was sent arrive. */
const arrive = () => new Promise((resolve) => setTimeout(resolve, 20));

let order = 0;
const mcp = (id: string, name: string, more = {}) => ({ id, type: "mcp_call", server_label: "lab", name, arguments: "{}", output: null, ...more });
const START = [{ type: "response.created", response: { id: "r", object: "response", status: "in_progress", output: [] } }];
const TEXT = (text: string) => [
  { type: "response.output_item.added", output_index: 0, item: { id: "m", type: "message", role: "assistant", content: [] } },
  { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: "m", part: { type: "output_text", text: "", annotations: [] } },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "m", delta: text },
];
const BEGIN = (id: string, name: string) => [
  { type: "response.output_item.added", output_index: order++, item: mcp(id, name) },
  { type: "response.mcp_call.in_progress", output_index: 0, item_id: id },
];
const FINISH = (id: string, name: string, output: string) => [
  { type: "response.mcp_call.completed", output_index: 0, item_id: id },
  { type: "response.output_item.done", output_index: 0, item: mcp(id, name, { output, status: "completed" }) },
];

it("a stop ends the stream at once when no tool runs", async () => {
  const { caller, seen, onError, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...TEXT("Hello"));
  await vi.waitFor(() => expect(seen).toContain("Hello"));
  caller.abort();
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "Hello"]);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("a tool that the provider runs is finished and reported, and then the connection is closed", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("a", "change_schedule", "changed"));
  await finished;
  // Nothing more is asked of the provider. What it does without a connection is not shown here.
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed"]);
  expect(requests).toBe(1);
});

it("a call that arrives in one packet with the last result has begun: it is finished and reported too", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "change_schedule", "changed"), ...BEGIN("b", "send_mail"));
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("b", "send_mail", "sent"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed", "call send_mail", "result sent"]);
});

it("a call that arrives complete in one packet with the last result is reported too", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "change_schedule", "changed"), ...BEGIN("b", "send_mail"), ...FINISH("b", "send_mail", "sent"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed", "call send_mail", "result sent"]);
});

it("of two tools that run at the same time both are finished", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "read_one"), ...BEGIN("b", "read_two"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "read_one", "one"));
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("b", "read_two", "two"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call read_one", "result one", "call read_two", "result two"]);
});

it("a stop that came before the request ends it too", async () => {
  const caller = new AbortController();
  caller.abort();
  const { seen, onError, finished } = await answer(caller);
  await finished;
  expect(seen).toEqual(["step"]);
  expect(onError).toHaveBeenCalledTimes(1);
});
