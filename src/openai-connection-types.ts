// The connector opens the sealed key only for callers reading the connection.

import type { SealedSecret } from "./deps";

export type OpenAIServiceTier = "default" | "flex" | "priority";

export type OpenAIConnection = {
  apiKey?: string;
  copyId?: string;
  projectId?: string;
  organizationId?: string;
  defaultModel?: string;
  serviceTier?: OpenAIServiceTier;
  loggingEnabled?: boolean;
  promptCachingEnabled?: boolean;
  lastValidatedAt?: string;
  availableModels?: string[];
};

/** Input to `updateOpenAIConnection` (no derived `lastValidatedAt`). */
export type OpenAIConnectionUpdate = {
  sealedApiKey?: SealedSecret;
  copyId?: string;
  projectId?: string;
  organizationId?: string;
  defaultModel?: string;
  serviceTier?: OpenAIServiceTier;
  loggingEnabled?: boolean;
  promptCachingEnabled?: boolean;
  availableModels?: string[];
};
