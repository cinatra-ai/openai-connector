import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../index", () => ({ writeOpenAILogFile: vi.fn(async () => {}) }));
vi.mock("../deps", () => ({ getOpenAIDeps: () => ({ isAppDevelopmentMode: () => false }) }));

import { writeOpenAILogFile } from "../index";
import { createOpenAIProviderAdapter } from "../adapter/openai-adapter";

/**
 * A stop while the provider streams (cinatra-ai/cinatra#7836), one group for each sentence of
 * the rule in `../adapter/stream-stop.ts`. The SDK is the real one; only the network is
 * replaced, and it breaks off like a real one when it is aborted.
 */
type Event = { type: string } & Record<string, unknown>;
/** Sends events in one packet. */
let push: (...events: Event[]) => void;
/** The provider ends this response by itself. */
let close: () => void;
/** The connection breaks. */
let drop: () => void;
let aborted = false;
let requests = 0;
let order = 0;
let places: Record<string, number> = {};

beforeEach(() => {
  vi.mocked(writeOpenAILogFile).mockClear();
  aborted = false;
  requests = 0;
  order = 0;
  places = {};
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Starts an answer and records what the caller gets, in its order. */
function start(signal?: AbortSignal, on: { text?: (text: string) => void; tool?: (name: string) => void } = {}) {
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.signal?.aborted) throw init.signal.reason;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (...events) =>
          controller.enqueue(new TextEncoder().encode(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")));
        close = () => controller.close();
        drop = () => controller.error(new Error("the connection broke"));
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          controller.error(init.signal!.reason);
        });
      },
    });
    requests += 1;
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }));
  const seen: string[] = [];
  const hostTool = (name: string) => ({
    name,
    description: "d",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      on.tool?.(name);
      return `${name} ran`;
    },
  });
  const finished = createOpenAIProviderAdapter({ apiKey: "test-only" }).stream({
    system: "s",
    messages: [{ role: "user", content: "p" }],
    tools: [{ type: "mcp", serverLabel: "lab", serverUrl: "https://lab.invalid/mcp", headers: {} }, hostTool("first"), hostTool("second")] as never,
    signal,
    onTextDelta: (text) => { seen.push(`text ${text}`); on.text?.(text); },
    onToolCall: (call) => void seen.push(`call ${call.name} ${JSON.stringify(call.arguments)}`),
    onToolResult: (output) => void seen.push(`result ${output.name} ${output.result}`),
    onStepStart: (step) => void seen.push(`start ${step}`),
    onStepEnd: (step) => void seen.push(`end ${step}`),
    onCitations: (citations) => void seen.push(`citations ${citations.length}`),
    onUsageData: (usage) => void seen.push(`usage ${usage.inputTokens}`),
    onError: () => void seen.push("error"),
  });
  return { seen, finished };
}
/** Waits for a request of the adapter. */
const request = (count: number) => vi.waitFor(() => expect(requests).toBe(count));
/** The adapter ends the answer by itself, and soon. */
const ended = async (finished: Promise<void>) => {
  const late = new Promise((resolve) => setTimeout(resolve, 1000, "still streams"));
  expect(await Promise.race([finished.then(() => "ended"), late])).toBe("ended");
};
/** Lets what was sent arrive. */
const arrive = () => new Promise((resolve) => setTimeout(resolve, 20));

/** The output index of an item, the same in all of its events. */
const at = (id: string) => (places[id] ??= order++);
const mcp = (id: string, more = {}) => ({ id, type: "mcp_call", server_label: "lab", name: `tool_${id}`, arguments: "{}", output: null, ...more });
const done = (id: string, output: string) => mcp(id, { output, status: "completed" });
const message = (text: string, annotations: unknown[] = []) =>
  ({ id: "m", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations }] });
const hostCall = (name: string) => ({ id: name, type: "function_call", call_id: name, name, arguments: "{}", status: "completed" });
const SOURCE = { type: "url_citation", url: "https://source.invalid/", title: "s", start_index: 0, end_index: 1 };

const START: Event[] = [{ type: "response.created", response: { id: "r", object: "response", status: "in_progress", output: [] } }];
const TEXT = (text: string, id = "m"): Event[] => [
  { type: "response.output_item.added", output_index: at(id), item: { id, type: "message", role: "assistant", content: [] } },
  { type: "response.content_part.added", output_index: at(id), content_index: 0, item_id: id, part: { type: "output_text", text: "", annotations: [] } },
  { type: "response.output_text.delta", output_index: at(id), content_index: 0, item_id: id, delta: text },
];
/** The model writes the call's arguments. */
const WRITE = (id: string): Event[] => [
  { type: "response.output_item.added", output_index: at(id), item: mcp(id) },
  { type: "response.mcp_call.in_progress", output_index: at(id), item_id: id },
  { type: "response.mcp_call_arguments.delta", output_index: at(id), item_id: id, delta: "{" },
];
/** The arguments are complete. */
const WRITTEN = (id: string): Event[] => [{ type: "response.mcp_call_arguments.done", output_index: at(id), item_id: id, arguments: "{}" }];
const BEGIN = (id: string) => [...WRITE(id), ...WRITTEN(id)];
const FINISH = (id: string, output: string): Event[] => [
  { type: "response.mcp_call.completed", output_index: at(id), item_id: id },
  { type: "response.output_item.done", output_index: at(id), item: done(id, output) },
];
const HOST_CALL = (name: string): Event[] => [
  { type: "response.output_item.added", output_index: at(name), item: hostCall(name) },
  { type: "response.function_call_arguments.delta", output_index: at(name), item_id: name, delta: "{}" },
];
const COMPLETE = (...output: unknown[]): Event[] => [
  { type: "response.completed", response: { id: "r", object: "response", status: "completed", output, usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 } } },
];

describe("after a stop nothing more of the answer goes to the caller", () => {
  it("no text, no source, no end of the step and no tool of the caller, also from the packet with the last result", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...TEXT("before"), ...BEGIN("a"));
    await arrive();
    caller.abort();
    push(...TEXT("while the call runs", "n"));
    await arrive();
    push(...FINISH("a", "one"), ...TEXT("beside the result", "o"), ...HOST_CALL("first"),
      ...COMPLETE(done("a", "one"), message("beside the result", [SOURCE]), hostCall("first")));
    close();
    await ended(finished);
    expect(seen).toEqual(["start 1", "text before", "call tool_a {}", "result tool_a one", "usage 7", "error"]);
    expect(requests).toBe(1);
  });

  it("no text of the same packet after the word at which the caller stopped", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal, { text: () => caller.abort() });
    await request(1);
    push(...START, ...TEXT("one"), ...TEXT("two", "n"));
    await ended(finished);
    expect(seen).toEqual(["start 1", "text one", "error"]);
  });

  it("a tool of the caller that runs is finished; the next one and the next step do not start", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal, { tool: () => caller.abort() });
    await request(1);
    push(...START, ...HOST_CALL("first"), ...HOST_CALL("second"), ...COMPLETE(hostCall("first"), hostCall("second")));
    close();
    await ended(finished);
    expect(seen).toEqual(["start 1", "end 1", "call first {}", 'result first "first ran"', "usage 7", "error"]);
    expect(requests).toBe(1);
  });
});

describe("a call whose arguments were complete before the stop is waited for, and its result is reported once", () => {
  it.each([["a", "b"], ["b", "a"]])("of two calls, %s ends first and then %s", async (first, second) => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...BEGIN("b"));
    await arrive();
    caller.abort();
    push(...FINISH(first, "one"));
    await arrive();
    expect(aborted).toBe(false);
    push(...FINISH(second, "two"));
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", `call tool_${first} {}`, `result tool_${first} one`, `call tool_${second} {}`, `result tool_${second} two`, "error"]);
  });

  it("two calls that end in one packet with the whole response are reported once each", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...BEGIN("b"));
    await arrive();
    caller.abort();
    push(...FINISH("b", "two"), ...FINISH("a", "one"), ...COMPLETE(done("a", "one"), done("b", "two")));
    close();
    await ended(finished);
    expect(seen).toEqual(["start 1", "call tool_b {}", "result tool_b two", "call tool_a {}", "result tool_a one", "usage 7", "error"]);
  });

  it("a result of a further call that stands in the packet with the last result is reported too", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"));
    await arrive();
    caller.abort();
    await arrive();
    push(...FINISH("a", "one"), ...BEGIN("c"), ...FINISH("c", "three"));
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "call tool_a {}", "result tool_a one", "call tool_c {}", "result tool_c three", "error"]);
  });

  it("a call that arrived in one packet with the word at which the caller stopped", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal, { text: () => caller.abort() });
    await request(1);
    push(...START, ...TEXT("stop here"), ...BEGIN("a"));
    await arrive();
    expect(aborted).toBe(false);
    push(...FINISH("a", "one"));
    await ended(finished);
    expect(seen).toEqual(["start 1", "text stop here", "call tool_a {}", "result tool_a one", "error"]);
  });

  it("a call that was finished before the stop", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...FINISH("a", "one"));
    await arrive();
    caller.abort();
    await ended(finished);
    expect(seen).toEqual(["start 1", "call tool_a {}", "result tool_a one", "error"]);
  });

  // `breaks`: an error of the connection. `closes`: its end, without the last event of the response.
  it.each(["breaks", "closes"])("the first of two calls, when the connection %s before the second one ends", async (how) => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...BEGIN("b"));
    await arrive();
    caller.abort();
    push(...FINISH("a", "one"));
    await arrive();
    if (how === "breaks") drop();
    else close();
    await ended(finished);
    expect(seen).toEqual(["start 1", "call tool_a {}", "result tool_a one", "error"]);
    expect(requests).toBe(1);
  });
});

describe("when no such call is open the stream ends and no further request goes out", () => {
  it("at once, when no call runs", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...TEXT("before"));
    await arrive();
    caller.abort();
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "text before", "error"]);
    expect(requests).toBe(1);
  });

  it("at once, when the arguments of a call are not complete", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...WRITE("a"));
    await arrive();
    caller.abort();
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "error"]);
  });

  it("with the last result, also beside a call whose arguments were complete only after the stop", async () => {
    const caller = new AbortController();
    const { seen, finished } = start(caller.signal);
    await request(1);
    push(...START, ...BEGIN("a"), ...WRITE("b"));
    await arrive();
    caller.abort();
    await arrive();
    push(...WRITTEN("b"));
    await arrive();
    expect(aborted).toBe(false);
    push(...FINISH("a", "one"), ...BEGIN("c"));
    await ended(finished);
    expect(aborted).toBe(true);
    expect(seen).toEqual(["start 1", "call tool_a {}", "result tool_a one", "error"]);
    expect(requests).toBe(1);
  });

  it("before the first request, when the stop came before it", async () => {
    const { seen, finished } = start(AbortSignal.abort());
    await ended(finished);
    expect(seen).toEqual(["error"]);
    expect(requests).toBe(0);
    expect(writeOpenAILogFile).not.toHaveBeenCalled();
  });
});

it.each([["no signal", undefined], ["a signal that is not used", new AbortController().signal]])("without a stop the caller gets the whole answer: %s", async (_name, signal) => {
  const { seen, finished } = start(signal);
  await request(1);
  push(...START, ...TEXT("Hello"), ...BEGIN("a"), ...FINISH("a", "one"), ...HOST_CALL("first"), ...HOST_CALL("second"),
    ...COMPLETE(message("Hello"), done("a", "one"), hostCall("first"), hostCall("second")));
  close();
  await request(2);
  push(...START, ...COMPLETE(message("Done", [SOURCE])));
  close();
  await finished;
  expect(seen).toEqual([
    "start 1", "text Hello", "call tool_a {}", "result tool_a one", "end 1",
    "call first {}", 'result first "first ran"', "call second {}", 'result second "second ran"',
    "start 2", "text Done", "citations 1", "end 2", "usage 7",
  ]);
  expect(aborted).toBe(false);
});
