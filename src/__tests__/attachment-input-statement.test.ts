import { describe, it, expect, vi } from "vitest";
import { validateLlmAttachmentInput } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

// The adapter states the attachment input OpenAI accepts through its
// `attachmentInput` member (cinatra-ai/cinatra#5113), so the host needs no rule
// of its own.

// The adapter constructor calls `new OpenAI(...)`; stub the SDK so no network
// client is built.
vi.mock("openai", () => ({
  default: class {
    constructor(_opts: unknown) {}
  },
}));

// The adapter's log writer is the connector's own `writeOpenAILogFile` (from
// `../index`); mock it so the adapter builds without a host.
vi.mock("../index", () => ({
  writeOpenAILogFile: vi.fn(async () => {}),
}));

import { createOpenAIProviderAdapter, OPENAI_ATTACHMENT_INPUT } from "../adapter/openai-adapter";
import { openaiUserContent } from "../adapter/adapter-floor";

const MB = 1024 * 1024;

// The one rule, for every GPT model, so a newer version needs no new entry.
const RULE = {
  modelPrefixes: ["gpt-"],
  mimeTypes: [
    "application/pdf",
    "text/plain",
    "text/markdown",
    "text/csv",
    "application/json",
    "image/",
  ],
  maxBytes: 32 * MB,
  nativeKind: "openai_input_file",
  cacheTtlMs: 6 * 60 * 60 * 1000,
};

function statement() {
  const attachmentInput = createOpenAIProviderAdapter({ apiKey: "sk-test" }).attachmentInput;
  if (!attachmentInput) throw new Error("the adapter states no attachment input");
  return attachmentInput;
}

describe("the adapter's attachment input statement", () => {
  it("states one rule", () => {
    expect(statement()).toBe(OPENAI_ATTACHMENT_INPUT);
    expect(statement().rules).toEqual([RULE]);
  });

  it("passes the SDK check whole, and the host reads the same rule back", () => {
    const checked = validateLlmAttachmentInput(statement());
    expect(checked).toEqual({ ok: true, value: { rules: [RULE] } });
  });

  it("names no media type twice, and a file handed back with the stated label reaches the request", () => {
    const [rule] = statement().rules;
    expect(new Set(rule.mimeTypes).size).toBe(rule.mimeTypes.length);
    const part = { nativeKind: rule.nativeKind, providerFileId: "file_1", mime: "application/pdf" };
    expect(openaiUserContent("look", [part])).toEqual([
      { type: "input_text", text: "look" },
      { type: "input_file", file_id: "file_1" },
    ]);
  });
});
