// What this connector offers, written out: a change of the manifest changes this file
// too. Core runs this suite when it takes a new version of the connector.

import { expect, it } from "vitest";

import manifest from "../../package.json";

it("declares the OpenAI provider, models and capabilities", () => {
  const { provider, models, capabilities } = manifest.cinatra.llmProvider;
  expect(provider).toBe("openai");
  expect(models.allowed).toEqual([
    "gpt-6.3-astra",
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5",
    "gpt-5-mini",
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-4o",
    "gpt-4o-mini",
  ]);
  expect(models.default).toBe("gpt-6.3-astra");
  expect(models.allowed).toContain(models.default);
  expect(capabilities).toEqual({
    function_tools: true,
    media_input: false,
    native_mcp: { status: "native", approval: "approval_required" },
  });
});
