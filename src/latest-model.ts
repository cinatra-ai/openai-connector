// The default model of this connector: the newest model of its class in OpenAI's
// own model list (cinatra-ai/cinatra#6978). The answer stays in the memory of the
// process, one per key; nothing is stored. A list that cannot be read never stops
// a call: the last answer of this process counts, else the declared default.

import { DECLARED_DEFAULT_OPENAI_MODEL, newestAstraModel } from "./model-rules";

const READ_INTERVAL_MS = 24 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 5_000;

/** The project and the organization count as part of the key, because each has a list
 *  of its own. */
type OpenAIKey = { apiKey: string; projectId?: string; organizationId?: string };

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

function latestFor(key: OpenAIKey): Latest {
  const id = JSON.stringify([key.apiKey, key.projectId ?? "", key.organizationId ?? ""]);
  let latest = latestByKey.get(id);
  if (!latest) {
    latest = { model: DECLARED_DEFAULT_OPENAI_MODEL, readAt: null, reading: null };
    latestByKey.set(id, latest);
  }
  return latest;
}

/** Takes the latest model of the key from a list that was read. */
export function keepLatestFrom(key: OpenAIKey, listed: string[]): void {
  const latest = latestFor(key);
  const newest = newestAstraModel(listed);
  if (newest) {
    latest.model = newest;
  } else {
    console.warn(
      "[openai-connector] no model in OpenAI's list belongs to the default class; the last known one stays.",
    );
  }
  latest.readAt = performance.now();
}

/** The latest model for this key. The first call of the process and then one call a
 *  day read the list through `readList`, which hands it to `keepLatestFrom`. Never
 *  throws. */
export async function latestOpenAIModel(
  key: OpenAIKey,
  readList: (signal: AbortSignal) => Promise<unknown>,
): Promise<string> {
  const latest = latestFor(key);
  if (!latest.reading && (latest.readAt === null || performance.now() - latest.readAt >= READ_INTERVAL_MS)) {
    latest.reading = readList(AbortSignal.timeout(READ_TIMEOUT_MS))
      .then(
        () => {},
        (error) => {
          latest.readAt = performance.now();
          console.warn(
            "[openai-connector] OpenAI's model list could not be read; the last known latest model stays:",
            failureClass(error),
          );
        },
      )
      .finally(() => {
        latest.reading = null;
      });
  }
  await latest.reading;
  return latest.model;
}
