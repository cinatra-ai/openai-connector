// The default model of this connector: the newest model of its class in OpenAI's
// own model list (cinatra-ai/cinatra#6978). The answer stays in the memory of the
// process, one per key; nothing is stored. A list that cannot be read never stops
// a call: the last answer of this process counts, else the declared default.

import { DECLARED_DEFAULT_OPENAI_MODEL, newestAstraModel } from "./model-rules";

const READ_INTERVAL_MS = 24 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 5_000;

type Latest = {
  /** The last answer of the list; until there is one, the declared default. */
  model: string;
  /** When the last read ended, a failed one included, on the process's own clock. */
  readAt: number | null;
  /** The read under way, which calls that arrive meanwhile share. */
  reading: Promise<void> | null;
};

const latestByKey = new Map<string, Latest>();

/** What the log says about a failed read: the HTTP status or the kind of error. Never
 *  its message, which can quote the key. */
function failureClass(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return `HTTP ${status}`;
  return error instanceof Error ? error.name : "unknown error";
}

async function readNewestListed(
  listModels: (signal: AbortSignal) => Promise<string[]>,
): Promise<string | null> {
  try {
    const newest = newestAstraModel(await listModels(AbortSignal.timeout(READ_TIMEOUT_MS)));
    if (!newest) {
      console.warn(
        "[openai-connector] no model in OpenAI's list belongs to the default class; the last known one stays.",
      );
    }
    return newest;
  } catch (error) {
    console.warn(
      "[openai-connector] OpenAI's model list could not be read; the last known latest model stays:",
      failureClass(error),
    );
    return null;
  }
}

/** The latest model for this key. The project and the organization count as part
 *  of the key, because each has a list of its own. The first call of the process
 *  and then one call a day read the list. Never throws. */
export async function latestOpenAIModel(
  key: { apiKey: string; projectId?: string; organizationId?: string },
  listModels: (signal: AbortSignal) => Promise<string[]>,
): Promise<string> {
  const id = JSON.stringify([key.apiKey, key.projectId ?? "", key.organizationId ?? ""]);
  let latest = latestByKey.get(id);
  if (!latest) {
    latest = { model: DECLARED_DEFAULT_OPENAI_MODEL, readAt: null, reading: null };
    latestByKey.set(id, latest);
  }
  const entry = latest;
  if (!entry.reading && (entry.readAt === null || performance.now() - entry.readAt >= READ_INTERVAL_MS)) {
    entry.reading = readNewestListed(listModels).then((newest) => {
      if (newest) entry.model = newest;
      entry.readAt = performance.now();
      entry.reading = null;
    });
  }
  await entry.reading;
  return entry.model;
}
