/**
 * The model of a call that names none, as the adapter sees it: the connection's
 * `defaultModel`, which `createAdapter()` in `../register.ts` fills with the
 * person's choice or the latest model, else the declared default. Never the
 * shell-incompatible base `gpt-5`, which was once a silent default.
 */
import { describe, it, expect, vi } from "vitest";

// The adapter constructor calls `new OpenAI(...)`; stub the SDK so no network
// client is built. Model resolution does not touch the SDK at all.
vi.mock("openai", () => ({
  default: class {
    constructor(_opts: unknown) {}
  },
}));

// The adapter's telemetry log writer is the connector's OWN `writeOpenAILogFile`
// (imported from `../index`). Mock it to a no-op — model resolution never logs.
vi.mock("../index", () => ({
  writeOpenAILogFile: vi.fn(async () => {}),
}));

import { createOpenAIProviderAdapter } from "../adapter/openai-adapter";

describe("createOpenAIProviderAdapter — model resolution", () => {
  it("falls back to the declared default when the connection names no model", () => {
    expect(createOpenAIProviderAdapter({ apiKey: "sk-test" }).defaultModel).toBe("gpt-6.3-astra");
    expect(createOpenAIProviderAdapter({ apiKey: "sk-test", defaultModel: "" }).defaultModel).toBe(
      "gpt-6.3-astra",
    );
  });

  it("honors the operator-configured connection.defaultModel when set", () => {
    const adapter = createOpenAIProviderAdapter({
      apiKey: "sk-test",
      defaultModel: "gpt-5.4",
    });
    expect(adapter.defaultModel).toBe("gpt-5.4");
  });

  it("honors an explicitly-configured base gpt-5 (operator choice still wins over the declared default)", () => {
    // gpt-5 remains a selectable model id; if the operator pins it, honor it.
    // The fix only removes gpt-5 as a SILENT default, not as a valid choice.
    const adapter = createOpenAIProviderAdapter({
      apiKey: "sk-test",
      defaultModel: "gpt-5",
    });
    expect(adapter.defaultModel).toBe("gpt-5");
  });
});
