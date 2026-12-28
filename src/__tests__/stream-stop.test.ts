import { afterEach, expect, it, vi } from "vitest";

vi.mock("../index", () => ({ writeOpenAILogFile: vi.fn(async () => {}) }));

import { createOpenAIProviderAdapter } from "../adapter/openai-adapter";

/**
 * A stop while the provider streams (cinatra-ai/cinatra#7836). The SDK is the real one;
 * only the network is replaced, and it breaks off like a real one when it is aborted.
 */
let push: (...events: Array<{ type: string } & Record<string, unknown>>) => void;
let complete: () => void;
let drop: () => void;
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
        complete = () => controller.close();
        drop = () => controller.error(new Error("the connection broke"));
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
  const runHostTool = vi.fn(async () => "ran");
  order = 0;
  places = {};
  const adapter = createOpenAIProviderAdapter({ apiKey: "test-only" });
  const finished = adapter.stream({
    system: "s",
    messages: [{ role: "user", content: "p" }],
    tools: [{ type: "mcp", serverLabel: "lab", serverUrl: "https://lab.invalid/mcp", headers: {} },
      { name: "host_tool", description: "d", parameters: { type: "object", properties: {} }, execute: runHostTool }] as never,
    signal: caller.signal,
    onTextDelta: (delta) => void seen.push(delta),
    onToolCall: (call) => void seen.push(`call ${call.name}`),
    onToolResult: (output) => void seen.push(`result ${output.result}`),
    onStepStart: () => void seen.push("step"),
    onStepEnd: vi.fn(),
    onCitations: (found) => void seen.push(`citations ${found.length}`),
    onError,
  });
  return { caller, seen, onError, runHostTool, finished };
}
/** Lets what was sent arrive. */
const arrive = () => new Promise((resolve) => setTimeout(resolve, 20));

let order = 0;
let places: Record<string, number> = {};
/** The output index of an item, the same in all of its events. */
const at = (id: string) => (places[id] ??= order++);
const mcp = (id: string, name: string, more = {}) => ({ id, type: "mcp_call", server_label: "lab", name, arguments: "{}", output: null, ...more });
const START = [{ type: "response.created", response: { id: "r", object: "response", status: "in_progress", output: [] } }];
const TEXT = (text: string) => [
  { type: "response.output_item.added", output_index: at("m"), item: { id: "m", type: "message", role: "assistant", content: [] } },
  { type: "response.content_part.added", output_index: at("m"), content_index: 0, item_id: "m", part: { type: "output_text", text: "", annotations: [] } },
  { type: "response.output_text.delta", output_index: at("m"), content_index: 0, item_id: "m", delta: text },
];
/** The model writes the call's arguments. */
const WRITE = (id: string, name: string) => [
  { type: "response.output_item.added", output_index: at(id), item: mcp(id, name) },
  { type: "response.mcp_call.in_progress", output_index: at(id), item_id: id },
  { type: "response.mcp_call_arguments.delta", output_index: at(id), item_id: id, delta: "{" },
];
/** The arguments are complete, and OpenAI runs the call. */
const BEGIN = (id: string, name: string) => [
  ...WRITE(id, name),
  { type: "response.mcp_call_arguments.done", output_index: at(id), item_id: id, arguments: "{}" },
];
const FINISH = (id: string, name: string, output: string) => [
  { type: "response.mcp_call.completed", output_index: at(id), item_id: id },
  { type: "response.output_item.done", output_index: at(id), item: mcp(id, name, { output, status: "completed" }) },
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

it.each([[["a", "one"], ["b", "two"]], [["b", "two"], ["a", "one"]]])("of two tools that run at the same time both are finished, %j first", async (...ends) => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "read_a"), ...BEGIN("b", "read_b"));
  await arrive();
  caller.abort();
  const [[first, one], [second, two]] = ends;
  push(...FINISH(first!, `read_${first}`, one!));
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH(second!, `read_${second}`, two!));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", `call read_${first}`, `result ${one}`, `call read_${second}`, `result ${two}`]);
});

it("a call that was finished is reported when the connection breaks after a stop while another one runs", async () => {
  const { caller, seen, onError, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "read_one"), ...BEGIN("b", "read_two"));
  await arrive();
  caller.abort();
  push(...FINISH("a", "read_one", "one"));
  await arrive();
  drop();
  await finished;
  expect(seen).toEqual(["step", "call read_one", "result one"]);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(requests).toBe(1);
});

it("no answer text goes out after a stop, neither while a tool runs nor beside its result", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...TEXT("Before"), ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  push(...TEXT("meanwhile"));
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("a", "change_schedule", "changed"), ...TEXT("Done"));
  await finished;
  expect(seen).toEqual(["step", "Before", "call change_schedule", "result changed"]);
});

it.each(["text", "a call of the caller's tool"])("a response that is complete before a stop can end it reports its calls and nothing else: %s", async (rest) => {
  const { caller, seen, onError, runHostTool, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"));
  await arrive();
  caller.abort();
  const more = rest === "text"
    ? { id: "m", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done", annotations: [{ type: "url_citation", url: "https://source.invalid/", title: "s", start_index: 0, end_index: 4 }] }] }
    : { id: "f", type: "function_call", call_id: "f", name: "host_tool", arguments: "{}", status: "completed" };
  push(...FINISH("a", "change_schedule", "changed"),
    { type: "response.output_item.added", output_index: at(more.id), item: more },
    { type: "response.completed", response: { id: "r", object: "response", status: "completed", output: [mcp("a", "change_schedule", { output: "changed", status: "completed" }), more] } });
  complete();
  await finished;
  expect(seen).toEqual(["step", "call change_schedule", "result changed"]);
  expect(runHostTool).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledTimes(1);
  expect(requests).toBe(1);
});

it("a call whose arguments are still being written does not start any more", async () => {
  const { caller, seen, onError, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...WRITE("a", "send_mail"));
  await arrive();
  caller.abort();
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step"]);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("a running call is finished, and one whose arguments are still being written does not start any more", async () => {
  const { caller, seen, finished } = await answer();
  await vi.waitFor(() => expect(requests).toBe(1));
  push(...START, ...BEGIN("a", "change_schedule"), ...WRITE("b", "send_mail"));
  await arrive();
  caller.abort();
  await arrive();
  expect(closed).toBe(false);
  push(...FINISH("a", "change_schedule", "changed"));
  await finished;
  expect(closed).toBe(true);
  expect(seen).toEqual(["step", "call change_schedule", "result changed"]);
  expect(requests).toBe(1);
});

it("a stop that came before the request ends it too", async () => {
  const caller = new AbortController();
  caller.abort();
  const { seen, onError, finished } = await answer(caller);
  await finished;
  expect(seen).toEqual(["step"]);
  expect(onError).toHaveBeenCalledTimes(1);
});
