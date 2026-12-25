import { getOpenAIDeps, type SealedSecret } from "./deps";
import type { OpenAIConnection, OpenAIConnectionUpdate } from "./openai-connection-types";

const ROW_ID = "openai";
const KEY_AAD = "@cinatra-ai/openai-connector:apiKey";

type StoredConnection = Omit<OpenAIConnection, "apiKey"> & { apiKey?: SealedSecret };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Keep the sealed key and unset preferences intact across unrelated writes.
function readRow(): StoredConnection | null {
  const value = getOpenAIDeps().readConnectorConfigFromDatabase<unknown>(ROW_ID, null);
  if (!isRecord(value)) return null;

  const row: StoredConnection = {};
  const { apiKey, serviceTier, availableModels } = value;
  if (isRecord(apiKey) && typeof apiKey.ciphertext === "string" && typeof apiKey.iv === "string") {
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

export function updateOpenAIConnection(input: OpenAIConnectionUpdate): void {
  const deps = getOpenAIDeps();
  const row = readRow() ?? {};
  if (input.apiKey) row.apiKey = deps.encryptSecret(input.apiKey, KEY_AAD);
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
