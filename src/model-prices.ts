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
// model id. For gpt-6.3-astra the multiplier is the one on its model page
// (https://developers.openai.com/api/docs/models/gpt-6.3-astra), read on
// 2026-12-25.

// Declared here and not taken from the SDK's surface type: `readPricing` is a
// member of that type since SDK 2.13.0 only, and the declared `sdkAbiRange`
// starts below it.
type StatedBatchRate = { model: string; batchMultiplier: number; asOf: string };

const BATCH_MULTIPLIER = 0.5;
const AS_OF = "2026-08-09";
const AS_OF_ASTRA = "2026-12-25";

/** The manifest's allowed models; the test keeps the two lists in step. */
const MODELS = [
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
];

/** New objects on every read, so a reader cannot change what the next one gets. */
export function readOpenAIModelPrices(): StatedBatchRate[] {
  return MODELS.map((model) => ({
    model,
    batchMultiplier: BATCH_MULTIPLIER,
    asOf: model === "gpt-6.3-astra" ? AS_OF_ASTRA : AS_OF,
  }));
}
