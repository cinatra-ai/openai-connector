import { getOpenAIDeps } from "./deps";
import { clearOpenAIConnection, readOpenAIConnection } from "./connection-store";

export class ConnectionChangeError extends Error {}

const unreadable = "The saved OpenAI key could not be read.";
const unconfirmed = "The connection service did not confirm the key. OpenAI is disconnected. Save the key again.";
const removed = "The OpenAI connection was removed meanwhile. Nothing was saved.";

const changeKey = Symbol.for("@cinatra-ai/openai-connector:connection-changes");
type Changes = {
  end: Promise<void>;
  clearing: Set<Promise<void>>;
  disconnects: number;
  lastRemoved: number;
  replacing: Promise<void> | null;
  version: number;
};
export function connectionChanges(): Changes {
  return ((globalThis as typeof globalThis & { [changeKey]?: Changes })[changeKey] ??= {
    end: Promise.resolve(), clearing: new Set<Promise<void>>(),
    disconnects: 0, lastRemoved: 0, replacing: null, version: 0,
  });
}

async function within<T>(work: Promise<T>, ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConnectionChangeError(message)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

// Only the caller races a deadline. The queue retains the work through cleanup.
function queueChange(run: () => Promise<void>) {
  const changes = connectionChanges();
  const result = changes.end.then(run);
  changes.end = result.catch(() => {});
  return result;
}

function keyOf(value: unknown) {
  const key = value && typeof value === "object" && "apiKey" in value ? value.apiKey : value;
  return typeof key === "string" && key.trim() ? key : null;
}

export function savedPointer() {
  try {
    return getOpenAIDeps().nango.getPrimarySavedConnection("openai");
  } catch {
    throw new ConnectionChangeError(unreadable);
  }
}

export async function readSavedConnection(opts?: { forceRefresh?: boolean }) {
  const { nango } = getOpenAIDeps();
  const changes = connectionChanges();
  const deadline = Date.now() + 30_000;
  for (let round = 0; round < 3; round++) {
    while (changes.replacing) await within(changes.replacing, deadline - Date.now(), unreadable);
    const version = changes.version;
    const pointer = savedPointer();
    if (!pointer) return null;
    const { providerConfigKey, connectionId } = pointer;
    const settings = readOpenAIConnection();
    let apiKey: string | null = null;
    try {
      apiKey = keyOf(await within(nango.getCredentials(providerConfigKey, connectionId, opts), 5_000, unreadable));
    } catch {
      // The service can quote the key. Retry only if the connection changed.
    }
    const current = savedPointer();
    if (
      version !== changes.version || current?.connectionId !== connectionId ||
      current.providerConfigKey !== providerConfigKey
    ) continue;
    if (apiKey) return { settings, apiKey };
    break;
  }
  throw new ConnectionChangeError(unreadable);
}

export async function saveSettings(
  start: number,
  apiKey: string | undefined,
  refuseWhenReplaced: () => Promise<void>,
  write: () => void,
) {
  const { nango } = getOpenAIDeps();
  const changes = connectionChanges();
  const previous = changes.end;
  let expired = false;
  async function check() {
    while (changes.clearing.size) await Promise.allSettled(changes.clearing);
    if (changes.lastRemoved > start) throw new ConnectionChangeError(removed);
    if (expired) throw new ConnectionChangeError(unconfirmed);
  }

  const work: Promise<void> = queueChange(async () => {
    await check();
    await refuseWhenReplaced();
    await check();
    if (!apiKey) return write();

    const providerConfigKey = nango.providerConfigKeys.openai;
    const connectionId = nango.connectionIds.openai;
    const record = { providerConfigKey, connectionId };
    let imported = false;
    let message = "The connection service did not take the key. Nothing was changed.";
    try {
      await nango.ensureIntegration({ provider: "openai", providerConfigKey, displayName: "Cinatra OpenAI" });
      await check();
      changes.replacing = work.catch(() => {});
      changes.version++;
      await nango.importConnection({ ...record, credentials: { type: "API_KEY", apiKey } });
      imported = true;
      message = unconfirmed;
      await check();
      const key = keyOf(await nango.getCredentials(providerConfigKey, connectionId, { forceRefresh: true }));
      await check();
      if (key !== apiKey) throw new ConnectionChangeError(unconfirmed);
      message = "The OpenAI settings could not be saved. OpenAI is disconnected. Save the key again.";
      write();
      message = unconfirmed;
      await nango.saveConnectionRecord("openai", record, { multiple: false });
      await check();
    } catch {
      if (expired || imported) {
        await Promise.allSettled([
          Promise.resolve().then(() => nango.clearConnectionRecords("openai")),
          Promise.resolve().then(() => nango.deleteConnectionStrict(providerConfigKey, connectionId)),
        ]);
      }
      throw new ConnectionChangeError(changes.lastRemoved > start ? removed : message);
    } finally {
      changes.replacing = null;
    }
  });
  try {
    await within(previous, 30_000, "Another change to the OpenAI connection is still running. Nothing was changed. Try again.");
    await within(work, 30_000, unconfirmed);
  } finally {
    expired = true;
  }
}

export async function disconnect() {
  const { nango } = getOpenAIDeps();
  const changes = connectionChanges();
  const saved = savedPointer();
  const deadline = Date.now() + 5_000;
  const removalError = "The OpenAI connection could not be removed. Try again.";
  const warning = "OpenAI is disconnected here. The copy of the key at the connection service may still exist.";
  const attempt = ++changes.disconnects;
  let settingsLeft = false;
  async function disconnectLocally() {
    try {
      await nango.clearConnectionRecords("openai");
    } catch {
      throw new ConnectionChangeError(removalError);
    }
    changes.lastRemoved = Math.max(changes.lastRemoved, attempt);
    try {
      clearOpenAIConnection();
    } catch {
      settingsLeft = true;
    }
  }

  const local = disconnectLocally();
  changes.clearing.add(local);
  const deletion = queueChange(async () => {
    await local;
    if (!saved && !nango.isConfigured()) return;
    const fixed = nango.connectionIds.openai;
    const ids = new Set([saved?.connectionId ?? fixed, fixed]);
    const results = await Promise.allSettled([...ids].map(async id =>
      nango.deleteConnectionStrict(id === saved?.connectionId ? saved.providerConfigKey : nango.providerConfigKeys.openai, id),
    ));
    if (results.some(result => result.status === "rejected")) throw new ConnectionChangeError(warning);
  });
  const done = () => changes.clearing.delete(local);
  void local.then(done, done);
  await within(local, 5_000, removalError);
  try {
    await within(deletion, deadline - Date.now(), warning);
  } catch {
    throw new ConnectionChangeError(settingsLeft ? removalError : warning);
  }
  if (settingsLeft) throw new ConnectionChangeError(removalError);
}
