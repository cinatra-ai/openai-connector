// The openai connector's `register(ctx)` server entry.
//
// Lazy/guarded host-access cutover: the host's settings/status/
// catalog surfaces (campaign actions, setup/ai, setup wizard, telemetry,
// logging, host-required packages, the connection-status route, the MCP
// llm-access test route) resolve this connector's readers/writers/actions
// through the `llm-provider-surface` capability instead of value-importing
// the package. Provider absence degrades each host feature per call.
//
// Transport-DI inversion (cinatra#151 Stage 3): this entry ALSO binds the
// connector's host deps slot (`registerOpenAIConnector(deps)`) by adapting
// the per-concern host services published in the capability registry —
// authorship of the transport registration moved connector-side; the host
// names this package nowhere. Every deps member resolves its host service
// LAZILY at call time, so
// activation order against the host's boot imports never matters.
// Registration-only (no I/O) — safe under required-extension-activation's
// prod-boot arming, and probe-safe (the hot-update probe records
// registerProvider calls inertly; its `resolveProviders` reads stay live, so
// a probe-bound deps slot resolves identically to an activation-bound one).
//
// HOST-PEER HYGIENE (host-peer-value-import ban): SDK imports here are
// TYPE-ONLY; the manage-permission guard for the action impls arrives as a
// VALUE through the host's `@cinatra-ai/host:extension-action-guard` service
// (the same enforcement the SDK `requireExtensionAction` slot binds). The
// imported package modules (index / log-capture-channel / actions-core) carry
// no SDK value imports.

import type {
  ExtensionHostContext,
  NangoSystemSurface,
  LlmProviderAdapterSurface,
} from "@cinatra-ai/sdk-extensions";
import {
  isOpenAIConnectionReady,
  getConfiguredOpenAIConnection,
  listAvailableOpenAIModels,
  resolveOpenAIDefaultModel,
  filterVisibleOpenAIModels,
  filterSelectableOpenAIModels,
  OPENAI_SERVICE_TIER_OPTIONS,
  getOpenAILoggingSettings,
  saveOpenAILoggingSettings,
  writeOpenAILogFile,
  type OpenAIConnectionConfig,
} from "./index";
import { OPENAI_LOG_CAPTURE_CHANNEL } from "./log-capture-channel";
import { makeOpenAIConnectionActions } from "./actions-core";
import { registerOpenAIUiActions } from "./register-ui-actions";
import { readOpenAIModelPrices } from "./model-prices";
import { registerOpenAIConnector, type OpenAIConnectorDeps } from "./deps";
// The relocated OpenAI request-translation adapter (llm-providers S4,
// cinatra#1715). The host's packages/llm resolves this connector's
// `createAdapter()` factory through the `llm-provider-adapter` capability
// instead of its in-core `providers/openai.ts` switch.
import { createOpenAIProviderAdapter } from "./adapter/openai-adapter";

const PACKAGE_NAME = "@cinatra-ai/openai-connector";

type HostActionGuard = {
  require(packageId: string, mode: "read" | "manage"): Promise<void>;
};

// Local STRUCTURAL shapes of the per-concern host services this connector
// adapts into its deps slot (capability impls are data; the ids are inlined
// string literals so the whole graph stays SDK-type-only). The host-side
// contract types live in @cinatra-ai/sdk-extensions; these stay local so the
// connector compiles against ANY host SDK it can meet during skew.
type HostConnectorConfigShape = {
  read<T>(connectorId: string, fallback: T): T;
  write(connectorId: string, value: unknown): void;
};
type HostOpenAIConnectionShape = {
  readRowFromDatabase: OpenAIConnectorDeps["readOpenAIConnectionFromDatabase"];
  read: OpenAIConnectorDeps["readOpenAIConnection"];
  update: OpenAIConnectorDeps["updateOpenAIConnection"];
  clear: OpenAIConnectorDeps["clearOpenAIConnection"];
  updateLoggingEnabled: OpenAIConnectorDeps["updateOpenAILoggingEnabled"];
};
type HostRuntimeModeShape = { isDevelopment(): boolean };
type HostNotificationsShape = { create: OpenAIConnectorDeps["createNotification"] };

/** Lazy per-concern host-service resolution (fail-loud on a missing service —
 * the host boot wiring publishes these before any connector call runs). */
function hostService<T>(ctx: ExtensionHostContext, capability: string): T {
  const provider = ctx.capabilities.resolveProviders(capability)[0];
  if (!provider) {
    throw new Error(
      `${PACKAGE_NAME}: host service "${capability}" is not registered — ` +
        `the host boot wiring (register-host-connector-services) must run before connector calls.`,
    );
  }
  return provider.impl as T;
}

/** The connector-authored nango-system surface (registered by the nango
 * gateway's own register(ctx) — a systemExtension, required at boot). */
function nangoSystem(ctx: ExtensionHostContext): NangoSystemSurface {
  const provider = ctx.capabilities.resolveProviders("nango-system")[0];
  const surface = provider?.impl as NangoSystemSurface | undefined;
  if (!surface || typeof surface.isNangoConfigured !== "function") {
    throw new Error(
      `${PACKAGE_NAME}: the "nango-system" capability surface is not registered — ` +
        `resolve at call time (post-activation), never at module eval.`,
    );
  }
  return surface;
}

/** Build the host-bound deps from the per-concern host services. Every member
 * resolves LAZILY at call time — constructing this object does no I/O and no
 * resolution (probe-safe). */
function buildHostBoundDeps(ctx: ExtensionHostContext): OpenAIConnectorDeps {
  const config = () => hostService<HostConnectorConfigShape>(ctx, "@cinatra-ai/host:connector-config");
  const connection = () => hostService<HostOpenAIConnectionShape>(ctx, "@cinatra-ai/host:openai-connection");
  const runtimeMode = () => hostService<HostRuntimeModeShape>(ctx, "@cinatra-ai/host:runtime-mode");
  const notifications = () => hostService<HostNotificationsShape>(ctx, "@cinatra-ai/host:notifications");
  const nango = () => nangoSystem(ctx);
  return {
    readConnectorConfigFromDatabase: <T,>(connectorId: string, fallback: T): T =>
      config().read(connectorId, fallback),
    writeConnectorConfigToDatabase: (connectorId, value) => config().write(connectorId, value),
    readOpenAIConnectionFromDatabase: () => connection().readRowFromDatabase(),
    readOpenAIConnection: () => connection().read(),
    updateOpenAIConnection: (input) => connection().update(input),
    clearOpenAIConnection: () => connection().clear(),
    updateOpenAILoggingEnabled: (loggingEnabled) => connection().updateLoggingEnabled(loggingEnabled),
    isAppDevelopmentMode: () => runtimeMode().isDevelopment(),
    createNotification: (input) => notifications().create(input),
    // Host-owned capture (cinatra#981) — `ctx.logger.capture`/`captureDirectory`
    // are ADDITIVE OPTIONAL minimum-minor methods (>=2.3.0); feature-detected so
    // this connector still activates (logging degrades to a no-op) against an
    // older host pinned below the 2.3.0 floor.
    captureLog: async (channel, entry) => {
      await ctx.logger.capture?.(channel, entry);
    },
    captureLogDirectory: (channel) => ctx.logger.captureDirectory?.(channel) ?? "",
    // Nango connection-storage members delegate to the connector-authored
    // nango-system surface at CALL time (the key maps are getters for the
    // same reason). `importConnection`/`ensureIntegration` inputs are cast at
    // this boundary: the surface owns the real NangoConnectorKey union /
    // required-displayName shape and this connector only ever passes valid
    // values (same note as the host-era binding).
    nango: {
      isConfigured: () => nango().isNangoConfigured(),
      getStatus: () => nango().getNangoStatus(),
      getFrontendConfig: () => nango().getNangoFrontendConfig(),
      getPrimarySavedConnection: (connectorKey) => nango().getPrimarySavedNangoConnection(connectorKey),
      ensureIntegration: (input) =>
        nango().ensureNangoIntegration(input as Parameters<NangoSystemSurface["ensureNangoIntegration"]>[0]),
      importConnection: (input) =>
        nango().importNangoConnection(input as Parameters<NangoSystemSurface["importNangoConnection"]>[0]),
      getCredentials: (providerConfigKey, connectionId, opts) =>
        nango().getNangoCredentials(providerConfigKey, connectionId, opts),
      saveConnectionRecord: (connectorKey, record, opts) =>
        nango().saveNangoConnectionRecord(connectorKey, record, opts),
      deleteConnection: (providerConfigKey, connectionId) =>
        nango().deleteNangoConnection(providerConfigKey, connectionId),
      clearConnectionRecords: (connectorKey) => nango().clearNangoConnectionRecords(connectorKey),
      // Vendor identity is OPEN at the SDK (#12): the surface's key maps are
      // `Record<string, string>` (no SDK-frozen union), so this connector
      // projects ITS OWN key out of the open map at the boundary.
      get providerConfigKeys() {
        return { openai: nango().providerConfigKeys.openai };
      },
      get connectionIds() {
        return { openai: nango().connectionIds.openai };
      },
    },
  };
}

export function register(ctx: ExtensionHostContext): void {
  // Transport-DI inversion: bind the host deps slot. Always-bind (the
  // bind-if-absent skew guard was swept once every host this connector can
  // meet is post-cutover): re-activation — incl. a hot-update digest swap —
  // re-binds fresh lazy resolvers, so a stale deps object can never outlive
  // its digest.
  registerOpenAIConnector(buildHostBoundDeps(ctx));

  // Resolve the host's action-guard service LAZILY at action-call time, so
  // activation order against the host boot imports never matters and a
  // missing guard FAILS CLOSED (the action throws; nothing executes ungated).
  const requireManage = async (): Promise<void> => {
    const provider = ctx.capabilities.resolveProviders(
      "@cinatra-ai/host:extension-action-guard",
    )[0];
    const guard = provider?.impl as HostActionGuard | undefined;
    if (!guard || typeof guard.require !== "function") {
      throw new Error(
        `${PACKAGE_NAME}: host action-guard service is not registered — refusing the ungated action.`,
      );
    }
    await guard.require(PACKAGE_NAME, "manage");
  };

  const actions = makeOpenAIConnectionActions(requireManage);

  ctx.capabilities.registerProvider("llm-provider-surface", {
    packageName: PACKAGE_NAME,
    impl: {
      providerId: "openai",
      // The prices this connector states for its models (cinatra#5066).
      readPricing: () => readOpenAIModelPrices(),
      isConnectionReady: (connection?: unknown) =>
        isOpenAIConnectionReady((connection ?? undefined) as OpenAIConnectionConfig | undefined),
      getConfiguredConnection: (connection?: unknown) =>
        getConfiguredOpenAIConnection(
          (connection ?? undefined) as OpenAIConnectionConfig | undefined,
        ),
      // Raw configured-key reader (cinatra#2453): the host's keyed credential
      // fingerprint treats a surface WITHOUT this member as `unreadable`, not
      // "no key" — so its absence forced the fail-closed reopened-key flow on
      // every committed OpenAI setup. `getConfiguredOpenAIConnection()` already
      // resolves nango-first then stored-key and returns null unless a
      // non-empty key exists, so this maps cleanly onto the host's
      // readable/absent split (mirrors the anthropic connector's reader).
      getConfiguredAPIKey: async () => (await getConfiguredOpenAIConnection())?.apiKey ?? null,
      listAvailableModels: (input: { projectId?: string; organizationId?: string }) =>
        listAvailableOpenAIModels(input),
      filterVisibleModels: (models: string[]) => filterVisibleOpenAIModels(models),
      filterSelectableModels: (models: string[]) => filterSelectableOpenAIModels(models),
      serviceTierOptions: OPENAI_SERVICE_TIER_OPTIONS,
      getLoggingSettings: () => getOpenAILoggingSettings(),
      saveLoggingSettings: (enabled: boolean) => saveOpenAILoggingSettings(enabled),
      // Host-resolved (cinatra#981) — was a connector-owned `node:fs` path.
      logDirectory: ctx.logger.captureDirectory?.(OPENAI_LOG_CAPTURE_CHANNEL) ?? "",
      // LLM provider adapter cutover (cinatra#151 Stage 2): the host's
      // packages/llm resolves these at call time instead of value-importing
      // the package. `writeLogFile` keeps the connector's logging-enabled
      // check + redaction; absence host-side degrades to a no-op.
      writeLogFile: (input: { label: string; kind: "request" | "response"; body: unknown }) =>
        writeOpenAILogFile({ label: input.label, kind: input.kind, body: input.body }),
      actions: {
        saveConnection: (formData: FormData) => actions.saveConnection(formData),
        clearConnection: () => actions.clearConnection(),
      },
    },
  });

  // ---- llm-provider-adapter surface (llm-providers S4, cinatra#1715) ----
  //
  // The full OpenAI request-translation adapter now lives IN this connector
  // (relocated from the host's packages/llm `providers/openai.ts`). The host's
  // packages/llm resolves the adapter through this NEW versioned
  // `llm-provider-adapter` capability instead of its in-core factory switch:
  // once a trusted surface is registered the host calls `createAdapter()` and
  // does NOT fall back to the legacy in-core factory (the host fails CLOSED on
  // an abiVersion it does not recognise). `createAdapter()` resolves the
  // connector-owned connection internally and returns null when the connector is
  // present-but-unconfigured — an AUTHORITATIVE "not configured" (the registry's
  // existing null-adapter semantics; no new error class). Registration does no
  // host I/O (probe-safe). The capability-id is a string literal because it stays
  // host-fenced in the SDK (`./internal`), exactly like the S1 surface above.
  ctx.capabilities.registerProvider("llm-provider-adapter", {
    packageName: PACKAGE_NAME,
    impl: {
      // ABI v1 is inlined as a literal (NOT value-imported from the host-peer
      // SDK — the host-peer-value-import ban keeps @cinatra-ai/sdk-extensions
      // TYPE-only over the serverEntry graph). The `satisfies
      // LlmProviderAdapterSurface` below type-checks this literal against the
      // leaf's `typeof LLM_PROVIDER_ADAPTER_ABI_VERSION`, so an ABI bump breaks
      // the build here rather than drifting silently.
      abiVersion: 1,
      providerId: "openai",
      createAdapter: async () => {
        const connection = await getConfiguredOpenAIConnection();
        if (!connection) return null;
        // The adapter keeps this model. The host asks for a new adapter for every
        // task, so a newer model counts from the next task on.
        const defaultModel = await resolveOpenAIDefaultModel(connection);
        return createOpenAIProviderAdapter({ ...connection, defaultModel });
      },
    } satisfies LlmProviderAdapterSurface,
  });

  // ---- schema-config named actions (cinatra#782) ----
  //
  // The connector's setup/settings surface is now declared as DATA in
  // package.json `cinatra.configSchema` (uiSurface:"schema-config"); the host
  // renders it WITHOUT connector React. Its fields reference these host-
  // registered named actions BY ID (READ/PROBE/WRITE), dispatched through
  // `/api/extensions/{installId}/actions/{actionId}`. The connection writes
  // REUSE the exact `actions-core` bodies (same validation/gating/model-list).
  // Every action re-asserts the "manage" gate first (the host endpoint
  // only enforces "use"-tier). Registration does no host I/O (probe-safe).
  // Requires the "ui" host port (declared in cinatra.requestedHostPorts).
  registerOpenAIUiActions(ctx, { requireManage, actions });
}
