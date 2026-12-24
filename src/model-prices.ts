// What this connector states about its models' prices: `readPricing` on its
// `llm-provider-surface` (cinatra-ai/cinatra#5066). Only what a price list does
// not carry: asynchronous batch work costs half the synchronous rate
// (`batchMultiplier`). No text price is stated, so core takes it from a price a
// person entered or from its price list. A static statement: no network call,
// no credential, no schedule.
//
// The multiplier is the one in core's own batch table
// (packages/metric-cost-api/src/pricing/index.ts) at core commit 4cab770f4, and
// `asOf` is the day core's table last wrote it. Core finds an entry by the exact
// model id.

import type { LlmProviderSurface } from "@cinatra-ai/sdk-extensions";

type StatedPrices = ReturnType<NonNullable<LlmProviderSurface["readPricing"]>>;

const BATCH_MULTIPLIER = 0.5;
const AS_OF = "2026-08-09";

/** The manifest's allowed models; the test keeps the two lists in step. */
const MODELS = [
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5",
  "gpt-5-mini",
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4o",
  "gpt-4o-mini",
];

/** New objects on every read, so a reader cannot change what the next one gets. */
export function readOpenAIModelPrices(): StatedPrices {
  return MODELS.map((model) => ({ model, batchMultiplier: BATCH_MULTIPLIER, asOf: AS_OF }));
}
