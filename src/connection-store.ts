import { getOpenAIDeps } from "./deps";
import type { OpenAIConnection, OpenAIConnectionUpdate } from "./openai-connection-types";

const ROW_ID = "openai";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Copy only settings, so any old apiKey disappears on the next write.
function readRow(): OpenAIConnection | null {
  const value = getOpenAIDeps().readConnectorConfigFromDatabase<unknown>(ROW_ID, null);
  if (!isRecord(value)) return null;

  const row: OpenAIConnection = {};
  const { serviceTier, availableModels } = value;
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
  const settings = readRow();
  if (!settings) return null;
  const development = getOpenAIDeps().isAppDevelopmentMode();
  return {
    ...settings,
    serviceTier: settings.serviceTier ?? (development ? "flex" : "default"),
    loggingEnabled: settings.loggingEnabled ?? false,
    promptCachingEnabled: settings.promptCachingEnabled ?? development,
    availableModels: settings.availableModels ?? [],
  };
}

export function updateOpenAIConnection(input: OpenAIConnectionUpdate): void {
  const deps = getOpenAIDeps();
  const row = readRow() ?? {};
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
