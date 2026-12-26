import { getOpenAIDeps } from "./deps";
import type { OpenAIConnection, OpenAIPreferences } from "./openai-connection-types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPreferences(): OpenAIPreferences {
  const value = getOpenAIDeps().readConnectorConfigFromDatabase<unknown>("openai", null);
  const row: OpenAIPreferences = {};
  if (isRecord(value)) {
    if (typeof value.loggingEnabled === "boolean") row.loggingEnabled = value.loggingEnabled;
    if (typeof value.promptCachingEnabled === "boolean") row.promptCachingEnabled = value.promptCachingEnabled;
  }
  return row;
}

export function settingsOf(value: unknown): OpenAIConnection {
  const settings: OpenAIConnection = readPreferences();
  if (!isRecord(value)) return settings;
  for (const field of ["projectId", "organizationId", "defaultModel", "lastValidatedAt"] as const) {
    if (typeof value[field] === "string") settings[field] = value[field];
  }
  const { serviceTier, availableModels } = value;
  if (serviceTier === "default" || serviceTier === "flex" || serviceTier === "priority") {
    settings.serviceTier = serviceTier;
  }
  if (Array.isArray(availableModels) && availableModels.every(model => typeof model === "string")) {
    settings.availableModels = availableModels;
  }
  return settings;
}

export function readOpenAIConnection() {
  let metadata;
  try {
    metadata = getOpenAIDeps().nango.getPrimarySavedConnection("openai")?.metadata;
  } catch {
    // The settings page also works without the extension.
  }
  return settingsOf(metadata);
}

export function updatePreferences(input: OpenAIPreferences) {
  const row = readPreferences();
  getOpenAIDeps().writeConnectorConfigToDatabase("openai", { ...row, ...input });
  if (input.loggingEnabled && !row.loggingEnabled) {
    console.warn("OpenAI logging is on. Full request and response bodies go to a local log file.");
  }
}
