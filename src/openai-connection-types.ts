export type OpenAIServiceTier = "default" | "flex" | "priority";

export type OpenAIPreferences = {
  loggingEnabled?: boolean;
  promptCachingEnabled?: boolean;
};

export type OpenAIConnection = OpenAIPreferences & {
  projectId?: string;
  organizationId?: string;
  defaultModel?: string;
  serviceTier?: OpenAIServiceTier;
  lastValidatedAt?: string;
  availableModels?: string[];
};

export type OpenAIConnectionUpdate = Omit<OpenAIConnection, "lastValidatedAt">;
