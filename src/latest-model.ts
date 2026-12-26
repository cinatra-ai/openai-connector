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
  /** The read under way. Everybody who needs the list meanwhile waits for this one, so
   *  an older read can never end after a newer one. */
  reading: Promise<string[]> | null;
};

const latestByKey = new Map<string, Latest>();

function latestFor(key: OpenAIKey): Latest {
  const id = JSON.stringify([key.apiKey, key.projectId ?? "", key.organizationId ?? ""]);
  let latest = latestByKey.get(id);
  if (!latest) {
    latest = { model: DECLARED_DEFAULT_OPENAI_MODEL, readAt: null, reading: null };
    latestByKey.set(id, latest);
  }
  return latest;
}

/** Why there is no list, in this connector's own words: a page, an address and a log
 *  can show it. OpenAI's own text stays out, because it can quote the key. */
export class ModelListError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ModelListError";
  }
}

export function modelListFailure(status?: number): string {
  if (status === undefined) return "OpenAI's model list could not be read. Try again later.";
  return `OpenAI refused to list its models (HTTP ${status}). ` +
    (status === 401 || status === 403
      ? "Check the API key, the project and the organization."
      : "Try again later.");
}

/** The ids of an answer of OpenAI's model list. An answer that is no readable list, that
 *  names no model or that holds a blank id is an error: it says nothing about the models
 *  of the key. */
async function modelIdsOf(response: Response): Promise<string[]> {
  if (!response.ok) {
    throw new ModelListError(modelListFailure(response.status), response.status);
  }
  const { data } = (await response.json()) as { data: Array<{ id: string }> };
  const ids = data.map(({ id }) => id.trim());
  if (ids.length === 0 || ids.includes("")) throw new SyntaxError("no model list");
  return ids.sort((left, right) => left.localeCompare(right));
}

/** What the log says about a failed read: the HTTP status or the kind of error. */
function failureClass(error: unknown): string {
  if (error instanceof ModelListError) return `HTTP ${error.status}`;
  return error instanceof Error ? error.name : "unknown error";
}

/** Asks OpenAI for the list with the key. */
type ListRequest = (signal: AbortSignal) => Promise<Response>;

async function readOnce(latest: Latest, request: ListRequest): Promise<string[]> {
  try {
    const ids = await modelIdsOf(await request(AbortSignal.timeout(READ_TIMEOUT_MS)));
    const newest = newestAstraModel(ids);
    if (newest) {
      latest.model = newest;
    } else {
      console.warn(
        "[openai-connector] no model in OpenAI's list belongs to the default class; the last known one stays.",
      );
    }
    return ids;
  } catch (error) {
    console.warn(
      "[openai-connector] OpenAI's model list could not be read; the last known latest model stays:",
      failureClass(error),
    );
    throw error instanceof ModelListError
      ? error
      : new ModelListError(modelListFailure());
  } finally {
    latest.readAt = performance.now();
    latest.reading = null;
  }
}

/** The models this key can use, from the read under way or else from a new one. Every
 *  read also says which model is the latest. Throws a `ModelListError`. */
export async function listModels(key: OpenAIKey, request: ListRequest): Promise<string[]> {
  const latest = latestFor(key);
  latest.reading ??= readOnce(latest, request);
  return [...(await latest.reading)];
}

/** The latest model for this key. The first call of the process and then one call a
 *  day read the list. Never throws. */
export async function latestModel(key: OpenAIKey, request: ListRequest): Promise<string> {
  const latest = latestFor(key);
  if (latest.readAt === null || performance.now() - latest.readAt >= READ_INTERVAL_MS) {
    await listModels(key, request).catch(() => {});
  }
  return latest.model;
}
