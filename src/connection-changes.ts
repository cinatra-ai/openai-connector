import { getOpenAIDeps } from "./deps";
import { settingsOf, updatePreferences } from "./connection-store";

export class ConnectionChangeError extends Error {}

const unreadable = "The saved OpenAI key could not be read.";
const notTaken = "The connection service did not take the key. Nothing was changed.";
const notSaved = "Unable to save the OpenAI settings. Nothing was changed.";
const removed = "The OpenAI connection was removed meanwhile. Nothing was saved.";
const changed = "Nothing was saved: the OpenAI key, project or organization was changed meanwhile. Reload the page and save again.";

const changeKey = Symbol.for("@cinatra-ai/openai-connector:connection-changes");
type Changes = { end: Promise<void>; disconnects: number };
const changes = ((globalThis as typeof globalThis & { [changeKey]?: Changes })[changeKey] ??= {
  end: Promise.resolve(), disconnects: 0,
});

// Only local steps wait here. A service that hangs must not block a disconnect.
function queueChange<T>(run: () => Promise<T>) {
  const result = changes.end.then(run);
  changes.end = result.then(() => {}, () => {});
  return result;
}

async function within<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error()), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function keyOf(value: unknown) {
  const key = value && typeof value === "object" && "apiKey" in value ? value.apiKey : value;
  return typeof key === "string" && key.trim() ? key : null;
}

export function savedPointer(failure: string | null = unreadable) {
  try {
    return getOpenAIDeps().nango.getPrimarySavedConnection("openai");
  } catch {
    if (failure === null) return null;
    throw new ConnectionChangeError(failure);
  }
}

type Pointer = NonNullable<ReturnType<typeof savedPointer>>;

async function readKey(pointer: Pointer, opts?: { forceRefresh?: boolean }) {
  try {
    const { providerConfigKey, connectionId } = pointer;
    return keyOf(await within(getOpenAIDeps().nango.getCredentials(providerConfigKey, connectionId, opts), 5_000));
  } catch {
    return null;
  }
}

export async function readSavedConnection(opts?: { forceRefresh?: boolean }, requireKey = false) {
  const failure = requireKey ? unreadable : null;
  let pointer = savedPointer(failure);
  if (!pointer) return null;
  for (let round = 0; round < 3; round++) {
    const apiKey = await readKey(pointer, opts);
    if (apiKey) return { settings: settingsOf(pointer.metadata), apiKey };
    const current = savedPointer(failure);
    if (!current) return null;
    if (current.connectionId === pointer.connectionId) break;
    pointer = current;
  }
  if (requireKey) throw new ConnectionChangeError(unreadable);
  return { settings: settingsOf(pointer.metadata), apiKey: undefined };
}

export async function startSave(typed?: string) {
  const disconnects = changes.disconnects;
  const previous = savedPointer(typed ? unreadable : notSaved);
  const apiKey = typed || (previous && await readKey(previous, { forceRefresh: true }));
  if (!apiKey) throw new ConnectionChangeError(previous ? `${unreadable} Enter the key again.` : "OpenAI is not connected.");
  const serviceFailure = typed ? notTaken : notSaved;
  return { disconnects, previous, apiKey, serviceFailure, settings: settingsOf(previous?.metadata) };
}

async function deleteCopy({ providerConfigKey, connectionId }: Pointer) {
  try {
    if (savedPointer()?.connectionId === connectionId) return false;
    await within(getOpenAIDeps().nango.deleteConnectionStrict(providerConfigKey, connectionId), 5_000);
    return true;
  } catch {
    return false;
  }
}

export async function saveSettings(
  start: Awaited<ReturnType<typeof startSave>>,
  metadata: Record<string, unknown>,
  promptCachingEnabled?: boolean,
) {
  const { nango } = getOpenAIDeps();
  const { previous, apiKey } = start;
  const connectionId = "cinatra-openai-" + crypto.randomUUID();
  let importing: Promise<unknown> | undefined;
  let record: Pointer;
  const deadline = Date.now() + 30_000;

  async function verify() {
    const { providerConfigKey } = record;
    await nango.ensureIntegration({ provider: "openai", providerConfigKey, displayName: "Cinatra OpenAI" });
    if (Date.now() >= deadline) return false;
    // Import even an unchanged key because the connect dialog and webhook rewrite the pointer from service metadata.
    importing = Promise.resolve().then(() =>
      nango.importConnection({ ...record, credentials: { type: "API_KEY", apiKey } }),
    );
    await importing;
    if (Date.now() >= deadline) return false;
    const value = await nango.getCredentials(providerConfigKey, connectionId, { forceRefresh: true });
    return Date.now() < deadline && keyOf(value) === apiKey;
  }

  function discard() {
    if (!importing) return;
    // A timed-out import can still create the copy.
    void importing.catch(() => {}).then(async () => {
      if (!await deleteCopy(record)) console.warn("Could not confirm removal of the unpublished OpenAI key.");
    });
  }

  try {
    record = { providerConfigKey: nango.providerConfigKeys.openai, connectionId, metadata };
    if (!await within(verify(), 30_000)) throw new ConnectionChangeError(start.serviceFailure);
  } catch {
    discard();
    throw new ConnectionChangeError(start.serviceFailure);
  }

  await queueChange(async () => {
    if (changes.disconnects !== start.disconnects) throw new ConnectionChangeError(removed);
    if (Date.now() >= deadline) throw new ConnectionChangeError(start.serviceFailure);
    if (savedPointer(notSaved)?.connectionId !== previous?.connectionId) throw new ConnectionChangeError(changed);
    try {
      await nango.saveConnectionRecord("openai", record, { multiple: false });
    } catch {
      if (savedPointer(notSaved)?.connectionId !== connectionId) throw new ConnectionChangeError(notSaved);
    }
  }).catch(error => {
    discard();
    throw error;
  });
  if (promptCachingEnabled !== undefined) {
    try {
      updatePreferences({ promptCachingEnabled });
    } catch {
      console.warn("Could not save the OpenAI prompt caching preference.");
    }
  }
  return previous && !await deleteCopy(previous)
    ? " The earlier copy of the key at the connection service may still exist."
    : "";
}

export async function disconnect() {
  changes.disconnects++;
  const { nango } = getOpenAIDeps();
  const previous = await queueChange(async () => {
    const failed = new ConnectionChangeError("The OpenAI connection could not be removed. Try again.");
    try {
      const pointer = savedPointer();
      if (!pointer) return null;
      // The host can report an error after the record is gone.
      await nango.clearConnectionRecords("openai").catch(() => {
        if (savedPointer()) throw failed;
      });
      return pointer;
    } catch {
      throw failed;
    }
  });
  if (!previous) throw new ConnectionChangeError("OpenAI is not connected.");
  if (!await deleteCopy(previous)) {
    throw new ConnectionChangeError("OpenAI is disconnected here. The copy of the key at the connection service may still exist.");
  }
}
