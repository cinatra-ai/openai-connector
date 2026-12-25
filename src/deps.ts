// The connector owns the connection row. The host provides storage and key sealing.
// Separate server bundles share the registered services through a global symbol.

export type SealedSecret = { ciphertext: string; iv: string };

/**
 * Structural shape of the Nango connection-storage surface the openai connector
 * uses. Inlined (NOT imported from `@cinatra-ai/nango-connector`) so the connector
 * carries no non-SDK `@cinatra-ai/*` code dependency — the host binds the concrete
 * impls at boot. Keys are literal-scoped to this connector's slug so an invalid
 * key can't compile here. Returns stay permissive (`unknown`); the connector reads
 * credentials defensively at the call site.
 *
 * Differs from gemini's capability in two ways: (1) `importConnection` accepts an
 * optional `connectorKey` + `metadata` (openai PASSES `connectorKey:"openai"` and
 * metadata; gemini omits both); (2) it exposes two render-helpers — `getStatus`
 * and `getFrontendConfig` — that the openai settings page reads.
 */
export interface OpenAINangoCapability {
  /** True when the workspace has Nango configured (credentials present). */
  isConfigured(): boolean;
  /** The primary saved cinatra-side connection pointer for this connector, or
   *  null when none is saved. */
  getPrimarySavedConnection(
    connectorKey: "openai",
  ): { providerConfigKey: string; connectionId: string; displayName?: string } | null;
  /** Ensure the provider-config (integration) row exists. */
  ensureIntegration(input: {
    provider: string;
    providerConfigKey: string;
    displayName?: string;
  }): Promise<unknown>;
  /** Upsert a connection record by (providerConfigKey, connectionId). openai
   *  now OMITS `connectorKey` so the cinatra-side pointer is NOT auto-saved
   *  before the readback verification (the pointer is saved via
   *  `saveConnectionRecord` only after the readback compare passes). */
  importConnection(input: {
    connectorKey?: string;
    providerConfigKey: string;
    connectionId: string;
    credentials: { type: string; apiKey: string };
    metadata?: Record<string, unknown>;
  }): Promise<unknown>;
  /** Read back the stored credentials. forceRefresh bypasses Nango's cache so
   *  write-then-read-back verification reads the just-written credential. */
  getCredentials(
    providerConfigKey: string,
    connectionId: string,
    opts?: { forceRefresh?: boolean },
  ): Promise<unknown>;
  /** Persist the cinatra-side pointer row AFTER a verified readback.
   *  `{ multiple: false }` enforces a single workspace-wide credential. The
   *  pointer is the "verified + committed" signal `getConfiguredOpenAIAPIKey`
   *  gates its Nango read on, so it must never be written before the readback
   *  compare passes. */
  saveConnectionRecord(
    connectorKey: "openai",
    record: {
      connectionId: string;
      providerConfigKey: string;
      displayName?: string;
      metadata?: Record<string, unknown>;
    },
    opts?: { multiple?: boolean },
  ): Promise<unknown>;
  /** Delete the Nango connection (scrubs stored credentials). */
  deleteConnection(providerConfigKey: string, connectionId: string): Promise<unknown>;
  /** Clear the cinatra-side pointer rows for this connector. */
  clearConnectionRecords(connectorKey: "openai"): Promise<unknown>;
  /** Provider-config-key bag — only this connector's slug is exposed. */
  providerConfigKeys: { openai: string };
  /** Connection-id bag — only this connector's slug is exposed. */
  connectionIds: { openai: string };
  /** Render-helper: connection status for the settings page. */
  getStatus(): { status: "connected" | "not_connected"; detail: string };
  /** Render-helper: the Nango frontend config the connect-card needs. */
  getFrontendConfig(): { apiURL?: string; baseURL?: string };
}

export interface OpenAIConnectorDeps {
  // connector_config (raw connectorId key)
  readConnectorConfigFromDatabase: <T>(connectorId: string, fallback: T) => T;
  writeConnectorConfigToDatabase: (connectorId: string, value: unknown) => void;
  encryptSecret: (plaintext: string, aad?: string) => SealedSecret;
  decryptSecret: (secret: SealedSecret, aad?: string) => string;
  // misc host singletons
  isAppDevelopmentMode: () => boolean;
  createNotification: (input: {
    title: string;
    body: string;
    kind?: "error" | "info" | "success" | "warning";
    href?: string;
  }) => Promise<void>;
  /** Nango connection-storage surface (host-bound from the nango-connector extension). */
  nango: OpenAINangoCapability;
  /** Host-owned request/response log capture — `ctx.logger.capture` (cinatra#981).
   *  Storage/rotation is entirely host-side; this connector still owns the
   *  enabled/opt-in gate (`resolveLoggingEnabled`) and the Authorization
   *  redaction, passing only an already-redacted `entry.body`. */
  captureLog: (channel: string, entry: { label: string; kind: "request" | "response"; body: unknown }) => Promise<void>;
  /** The host-resolved on-disk directory `captureLog` entries land in — a
   *  read-only display value for the telemetry page (cinatra#981). */
  captureLogDirectory: (channel: string) => string;
}

const OPENAI_DEPS_KEY = Symbol.for("@cinatra-ai/openai-connector:host-deps/v1");
type DepsHolder = { [k: symbol]: OpenAIConnectorDeps | null | undefined };
const _holder = globalThis as unknown as DepsHolder;

/**
 * Wire the runtime deps. Bound by the connector's own `register(ctx)` at
 * activation (transport-DI inversion, cinatra#151 Stage 3) — and, on hosts
 * that predate the cutover, statically at boot by the host's transport
 * binder. Re-calling replaces — tests swap stubs.
 */
export function registerOpenAIConnector(deps: OpenAIConnectorDeps): void {
  _holder[OPENAI_DEPS_KEY] = deps;
}


export function getOpenAIDeps(): OpenAIConnectorDeps {
  const deps = _holder[OPENAI_DEPS_KEY];
  if (!deps) {
    throw new Error(
      "@cinatra-ai/openai-connector: host runtime deps not registered. " +
        "Call registerOpenAIConnector(deps) at boot.",
    );
  }
  return deps;
}

/** @internal test-only. */
export function _resetOpenAIDepsForTests(): void {
  _holder[OPENAI_DEPS_KEY] = null;
}
