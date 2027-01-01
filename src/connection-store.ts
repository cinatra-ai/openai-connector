import { getOpenAIDeps, type SealedSecret } from "./deps";
import type { OpenAIConnection, OpenAIConnectionUpdate } from "./openai-connection-types";

const ROW_ID = "openai";
const KEY_AAD = "@cinatra-ai/openai-connector:apiKey";

type StoredConnection = Omit<OpenAIConnection, "apiKey"> & { apiKey?: SealedSecret };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSealedSecret(value: unknown): value is SealedSecret {
  return isRecord(value) && typeof value.ciphertext === "string" && typeof value.iv === "string";
}

function requireSealedKey(value: unknown): SealedSecret {
  if (!isSealedSecret(value)) throw new TypeError("Expected a sealed OpenAI key.");
  return value;
}

export function sealOpenAIKey(apiKey: string): SealedSecret {
  return requireSealedKey(getOpenAIDeps().encryptSecret(apiKey, KEY_AAD));
}

// Keep the sealed key and unset preferences intact across unrelated writes.
function readRow(): StoredConnection | null {
  return rowOf(readRecord());
}

function readRecord(): unknown {
  return getOpenAIDeps().readConnectorConfigFromDatabase<unknown>(ROW_ID, null);
}

function rowOf(value: unknown): StoredConnection | null {
  if (!isRecord(value)) return null;

  const row: StoredConnection = {};
  const { apiKey, serviceTier, availableModels } = value;
  if (isSealedSecret(apiKey)) {
    row.apiKey = { ciphertext: apiKey.ciphertext, iv: apiKey.iv };
  }
  for (const field of ["projectId", "organizationId", "defaultModel", "lastValidatedAt"] as const) {
    if (typeof value[field] === "string") row[field] = value[field];
  }
  if (serviceTier === "default" || serviceTier === "flex" || serviceTier === "priority") {
    row.serviceTier = serviceTier;
  }
  if (typeof value.loggingEnabled === "boolean") row.loggingEnabled = value.loggingEnabled;
  if (typeof value.promptCachingEnabled === "boolean") row.promptCachingEnabled = value.promptCachingEnabled;
  if (Array.isArray(availableModels) && availableModels.every((model) => typeof model === "string")) {
    row.availableModels = availableModels;
  }
  return row;
}

function settingsOf(row: StoredConnection): Omit<OpenAIConnection, "apiKey"> {
  const { apiKey: _apiKey, ...settings } = row;
  const development = getOpenAIDeps().isAppDevelopmentMode();
  return {
    ...settings,
    serviceTier: settings.serviceTier ?? (development ? "flex" : "default"),
    loggingEnabled: settings.loggingEnabled ?? false,
    promptCachingEnabled: settings.promptCachingEnabled ?? development,
    availableModels: settings.availableModels ?? [],
  };
}

export function readOpenAIConnection(): OpenAIConnection | null {
  const row = readRow();
  if (!row) return null;
  const connection: OpenAIConnection = settingsOf(row);
  if (row.apiKey) {
    try {
      connection.apiKey = getOpenAIDeps().decryptSecret(row.apiKey, KEY_AAD);
    } catch {
      // The instance key may be unavailable. Settings are still usable.
    }
  }
  return connection;
}

/** The stored settings that are no secret, for a page that shows them. They are there also when
 *  no key is stored or the stored one cannot be read; whether a key is stored is not stated.
 *  The key is not decrypted. */
export function readStoredOpenAISettings(): Omit<OpenAIConnection, "apiKey"> | null {
  const row = readRow();
  return row && settingsOf(row);
}

export function updateOpenAIConnection(input: OpenAIConnectionUpdate): void {
  const deps = getOpenAIDeps();
  const row = readRow() ?? {};
  if (input.sealedApiKey !== undefined) row.apiKey = requireSealedKey(input.sealedApiKey);
  for (const field of ["projectId", "organizationId", "defaultModel"] as const) {
    if (input[field] !== undefined) row[field] = input[field];
  }
  if (input.serviceTier !== undefined) row.serviceTier = input.serviceTier;
  if (input.loggingEnabled !== undefined) row.loggingEnabled = input.loggingEnabled;
  if (input.promptCachingEnabled !== undefined) row.promptCachingEnabled = input.promptCachingEnabled;
  if (input.availableModels !== undefined) row.availableModels = input.availableModels;
  row.lastValidatedAt = new Date().toISOString();
  deps.writeConnectorConfigToDatabase(ROW_ID, row);
}

// From the record itself, because rowOf leaves out a key record that is not complete.
function recordHoldsKey(record: unknown): boolean {
  return isRecord(record) && record.apiKey !== undefined && record.apiKey !== null && record.apiKey !== "";
}

/** What the provider surface states as stored (cinatra#5114): the settings that are no secret,
 *  and whether a key is stored, in the row or at the connection service. The key is not decrypted. */
export function readStoredSettings() {
  const record = readRecord();
  const row = rowOf(record);
  const { projectId, organizationId, defaultModel, serviceTier, availableModels, lastValidatedAt } =
    row ? settingsOf(row) : ({} as Partial<OpenAIConnection>);
  const settings = { projectId, organizationId, defaultModel, serviceTier, availableModels, lastValidatedAt };
  return {
    keyStored: recordHoldsKey(record) || Boolean(getOpenAIDeps().nango.getPrimarySavedConnection("openai")),
    ...Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined)) as Partial<typeof settings>,
  };
}

type EnvironmentKey = { apiKey: string; projectId?: string; organizationId?: string; replace?: boolean };

/**
 * What a key of the environment means for the row as it is now, from one reading of it. The key
 * goes in when the row has none, or with `replace`. A key of the row stays otherwise, also one
 * that cannot be read; `connection` is then there only when nobody has checked it. `write`
 * stores the key with the models that OpenAI listed for `connection`, or as unchecked without
 * them. It writes the row that was read, so the key and its models always belong together.
 */
export function planEnvironmentKey(input: EnvironmentKey) {
  const record = readRecord();
  const row = rowOf(record) ?? {};
  const stored = recordHoldsKey(record);
  const outcome = !stored ? "stored" as const : input.replace ? "replaced" as const : "kept" as const;

  let apiKey: string;
  if (outcome === "kept") {
    if (!row.apiKey || row.lastValidatedAt) return { outcome };
    try {
      apiKey = getOpenAIDeps().decryptSecret(row.apiKey, KEY_AAD);
    } catch {
      return { outcome };
    }
  } else {
    apiKey = input.apiKey.trim();
    if (!apiKey) throw new Error("The environment supplies no OpenAI key.");
    if (input.projectId) row.projectId = input.projectId;
    if (input.organizationId) row.organizationId = input.organizationId;
  }

  return {
    outcome,
    connection: { apiKey, projectId: row.projectId, organizationId: row.organizationId },
    write(availableModels?: string[]): void {
      if (outcome === "kept") {
        if (!availableModels) return;
      } else {
        try {
          row.apiKey = sealOpenAIKey(apiKey);
        } catch {
          // Our own words only: another text can quote the key.
          throw new Error("The OpenAI key of the environment could not be stored.");
        }
      }
      if (availableModels) row.lastValidatedAt = new Date().toISOString();
      else delete row.lastValidatedAt;
      row.availableModels = availableModels ?? [];
      getOpenAIDeps().writeConnectorConfigToDatabase(ROW_ID, row);
    },
  };
}

export function clearOpenAIConnection(): void {
  const row = readRow() ?? {};
  delete row.apiKey;
  delete row.projectId;
  delete row.organizationId;
  delete row.lastValidatedAt;
  row.availableModels = [];
  getOpenAIDeps().writeConnectorConfigToDatabase(ROW_ID, row);
}

export function updateOpenAILoggingEnabled(enabled: boolean): void {
  const row = readRow() ?? {};
  getOpenAIDeps().writeConnectorConfigToDatabase(ROW_ID, { ...row, loggingEnabled: enabled });
  if (enabled && !row.loggingEnabled) {
    console.warn("OpenAI logging is on. Full request and response bodies go to a local log file.");
  }
}
