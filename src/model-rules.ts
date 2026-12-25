// What this connector knows about OpenAI model ids: which ids belong to the
// class its default comes from, which models think, which effort they take, how
// long an answer can be and which service tier they run on. Model names change,
// so each rule stands here once, with the page it follows and the day that page
// was read.

import type { GenerateInput } from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";

/** The reasoning efforts a caller can name. */
export type OpenAIEffort = NonNullable<GenerateInput["reasoningEffort"]>;

/** The effort of a call whose caller names none. */
export const DEFAULT_OPENAI_EFFORT: OpenAIEffort = "medium";

/** The value of the select's "Latest" option. It is never stored: a connection
 *  that follows the latest model stores an empty model. */
export const LATEST_MODEL_OPTION = "latest";

/**
 * The default model of a process that has not read the model list yet or cannot
 * read it. It equals `cinatra.llmProvider.models.default` in package.json; a test
 * keeps the two in step.
 */
export const DECLARED_DEFAULT_OPENAI_MODEL = "gpt-6.3-astra";

/**
 * The class of the default model: OpenAI's Astra line, its top model, whose id is
 * exactly `gpt-<version>-astra`. Dated snapshots, previews and other variants
 * carry more than that and do not match, and neither do Sol, Luna, mini, nano,
 * pro and codex.
 *
 * https://developers.openai.com/api/docs/models and
 * https://developers.openai.com/api/docs/models/gpt-6.3-astra, read on 2026-12-25.
 */
const ASTRA_MODEL_ID = /^gpt-(\d+)(?:\.(\d+))?-astra$/;

/** The newest model of the class in `modelIds`, or null when none belongs to it. */
export function newestAstraModel(modelIds: readonly string[]): string | null {
  let newest: { id: string; major: number; minor: number } | null = null;
  for (const id of modelIds) {
    const match = ASTRA_MODEL_ID.exec(id);
    if (!match) continue;
    const major = Number(match[1]);
    const minor = Number(match[2] ?? 0);
    if (!newest || major > newest.major || (major === newest.major && minor > newest.minor)) {
      newest = { id, major, minor };
    }
  }
  return newest?.id ?? null;
}

/** The version of a GPT id as [major, minor], or null for every other id. */
function gptVersion(model: string): [number, number] | null {
  const match = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(model);
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : null;
}

/** GPT models that do not think, or of which this connector cannot tell. */
const OTHER_VARIANT = /chat|image|audio|realtime|search|transcribe|tts/;

/**
 * Whether `model` thinks before it answers. GPT models think from GPT-5 on. An id
 * this rule cannot place counts as one that does not.
 *
 * https://developers.openai.com/api/docs/guides/reasoning, read on 2026-12-25.
 */
export function thinks(model: string): boolean {
  const version = gptVersion(model);
  return version !== null && version[0] >= 5 && !OTHER_VARIANT.test(model);
}

/**
 * The effort to send for `model`: the caller's, else medium, or undefined when
 * the model does not take that level. Models that think take low, medium and high,
 * except the pro variants: those start at medium, and `gpt-5-pro` takes high only.
 *
 * https://developers.openai.com/api/docs/guides/reasoning and the pages of
 * gpt-6.3-astra, gpt-5.5-pro, gpt-5.4-pro, gpt-5.4 and gpt-5 under
 * https://developers.openai.com/api/docs/models, read on 2026-12-25.
 */
export function effortFor(model: string, asked?: OpenAIEffort): OpenAIEffort | undefined {
  const effort = asked ?? DEFAULT_OPENAI_EFFORT;
  if (!thinks(model)) return undefined;
  if (/-pro(-|$)/.test(model)) {
    if (effort === "low") return undefined;
    if (effort === "medium" && /^gpt-5-pro/.test(model)) return undefined;
  }
  return effort;
}

/**
 * Room for the thinking, which OpenAI counts toward the output limit. "OpenAI
 * recommends reserving at least 25,000 tokens for reasoning and outputs."
 *
 * https://developers.openai.com/api/docs/guides/reasoning, read on 2026-12-25.
 */
export const THINKING_RESERVE_TOKENS = 25_000;

/** The longest output of the models that think, as each model page above states. */
export const MAX_OUTPUT_TOKENS = 128_000;

/**
 * The output limit to send for a caller's limit, which means the answer: for a
 * model that thinks, the caller's limit and the reserve, up to the model's own
 * maximum. Every other model gets the caller's limit unchanged.
 */
export function outputLimitFor(model: string, answerLimit: number): number {
  if (!thinks(model)) return answerLimit;
  return Math.max(answerLimit, Math.min(answerLimit + THINKING_RESERVE_TOKENS, MAX_OUTPUT_TOKENS));
}

/**
 * The service tier to send for `model`. "Flex is unavailable on GPT-6.2 Astra and
 * GPT-6.2 Sol, and we won't be adding it to future models", so a connection set to
 * flex runs such a model on the standard tier.
 *
 * https://developers.openai.com/api/docs/guides/flex-processing, read on 2026-12-25.
 */
export function serviceTierFor<Tier extends string>(
  model: string,
  tier: Tier | undefined,
): Tier | "default" | undefined {
  if (tier !== "flex") return tier;
  const version = gptVersion(model);
  const withoutFlex =
    version !== null && (version[0] > 6 || (version[0] === 6 && version[1] >= 2));
  return withoutFlex ? "default" : tier;
}
