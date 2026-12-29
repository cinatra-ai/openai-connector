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
  const value = getOpenAIDeps().readConnectorConfigFromDatabase<unknown>(ROW_ID, null);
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

/** Whether a key is stored, also one that cannot be read. It asks the row itself, because
 *  readRow leaves out a record that is not complete. */
export function hasStoredOpenAIKey(): boolean {
  const row = getOpenAIDeps().readConnectorConfigFromDatabase<unknown>(ROW_ID, null);
  return isRecord(row) && row.apiKey !== undefined && row.apiKey !== null && row.apiKey !== "";
}

export function readOpenAIConnection(): OpenAIConnection | null {
  const row = readRow();
  if (!row) return null;
  const { apiKey, ...settings } = row;
  const deps = getOpenAIDeps();
  const development = deps.isAppDevelopmentMode();
  const connection: OpenAIConnection = {
    ...settings,
    serviceTier: settings.serviceTier ?? (development ? "flex" : "default"),
    loggingEnabled: settings.loggingEnabled ?? false,
    promptCachingEnabled: settings.promptCachingEnabled ?? development,
    availableModels: settings.availableModels ?? [],
  };
  if (apiKey) {
    try {
      connection.apiKey = deps.decryptSecret(apiKey, KEY_AAD);
    } catch {
      // The instance key may be unavailable. Settings are still usable.
    }
  }
  return connection;
}

/** The stored settings that are no secret, for a page that shows them. They are there also when
 *  no key is stored or the stored one cannot be read; whether a key is stored is not stated. */
export function readStoredOpenAISettings(): Omit<OpenAIConnection, "apiKey"> | null {
  const connection = readOpenAIConnection();
  if (!connection) return null;
  const { apiKey: _apiKey, ...settings } = connection;
  return settings;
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

/** Store a key that nobody has checked. The row no longer counts as checked, and
 *  the list of models goes, because it is the one of the former key. */
export function storeUncheckedOpenAIKey(input: {
  sealedApiKey: SealedSecret;
  projectId?: string;
  organizationId?: string;
}): void {
  const row = readRow() ?? {};
  row.apiKey = requireSealedKey(input.sealedApiKey);
  if (input.projectId) row.projectId = input.projectId;
  if (input.organizationId) row.organizationId = input.organizationId;
  delete row.lastValidatedAt;
  row.availableModels = [];
  getOpenAIDeps().writeConnectorConfigToDatabase(ROW_ID, row);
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
