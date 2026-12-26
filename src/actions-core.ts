// OpenAI connection action CORE — the action bodies, parameterized by
// the manage-permission guard. Two build sites consume this factory:
//   - `./actions.ts` ("use server"): the static server actions, guarded by the
//     SDK's `requireExtensionAction` (unchanged public behavior);
//   - `./register.ts` (serverEntry): the `llm-provider-surface` capability
//     impls, guarded by the host's `@cinatra-ai/host:extension-action-guard`
//     service — the serverEntry graph must keep SDK peers type-only
//     (host-peer-value-import ban), so the guard arrives as a VALUE through
//     `ctx.capabilities`, never via an SDK value import.
//
// Both guards enforce the SAME host policy (the SDK slot and the host service
// bind the same enforcement); every action body gates BEFORE doing anything.

import { redirect } from "next/navigation";
import { z } from "zod";
import { getOpenAIDeps } from "./deps";
import { clearOpenAIConnection, readOpenAIConnection, updateOpenAIConnection } from "./connection-store";
import { ModelListError } from "./latest-model";
import { LATEST_MODEL_OPTION } from "./model-rules";
import { CONNECTION_REPLACED_MESSAGE, modelNotListedMessage } from "./save-messages";
import {
  clearOpenAIConnectionFromNango,
  getDefaultOpenAIServiceTier,
  getConfiguredOpenAIConnection,
  listAvailableOpenAIModels,
  syncOpenAIConnectionToNango,
} from "./index";

/** The manage-permission gate both build sites inject. MUST fail closed. */
export type OpenAIManageGuard = () => Promise<void>;

/** The limit for each step that cleans up after a key that could not be verified. */
const CLEANUP_BUDGET_MS = 5_000;

async function withBudget<T>(work: Promise<T>, timeoutReason: string, budgetMs = CLEANUP_BUDGET_MS): Promise<T> {
  let budget: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        budget = setTimeout(() => reject(new Error(timeoutReason)), budgetMs);
      }),
    ]);
  } finally {
    if (budget !== undefined) clearTimeout(budget);
  }
}

// All bundles share this chain in one process. It does not lock across processes.
const changeChain = Symbol.for("@cinatra-ai/openai-connector:connectionChanges");
const changeTimeout = "Another change to the OpenAI connection is still running. Nothing was changed. Try again.";

function changeConnection<T>(change: () => Promise<T>, errorRedirectTo?: string): Promise<T> {
  const shared = globalThis as typeof globalThis & { [changeChain]?: Promise<void> };
  const previous = shared[changeChain] ?? Promise.resolve();
  const result = withBudget(previous, changeTimeout, 30_000).then(change, error => {
    if (errorRedirectTo) redirect(`${errorRedirectTo}error=${encodeURIComponent(changeTimeout)}`);
    throw error;
  });
  // A timed out caller leaves, but the next change still waits for the running one.
  shared[changeChain] = Promise.allSettled([previous, result]).then(() => {});
  return result;
}

const UNVALIDATED_MESSAGE = "Unable to validate the OpenAI API connection.";

const openAIConnectionSchema = z.object({
  apiKey: z.string().optional(),
  projectId: z.string().optional(),
  organizationId: z.string().optional(),
  serviceTier: z.enum(["default", "flex", "priority"]).optional(),
  defaultModel: z.string().optional(),
  promptCachingEnabled: z.string().optional(),
});

export function makeOpenAIConnectionActions(requireManage: OpenAIManageGuard) {
  async function saveConnection(formData: FormData): Promise<void> {
    await requireManage();
    const parsed = openAIConnectionSchema.parse({
      apiKey: formData.get("apiKey") ?? undefined,
      projectId: formData.get("projectId") ?? undefined,
      organizationId: formData.get("organizationId") ?? undefined,
      serviceTier: formData.get("serviceTier") ?? undefined,
      defaultModel: formData.get("defaultModel") ?? undefined,
      promptCachingEnabled: formData.get("promptCachingEnabled") ?? undefined,
    });

    const rawRedirect = (formData.get("redirectTo") as string | null)?.trim() ?? "";
    const redirectTo = rawRedirect.startsWith("/") ? rawRedirect : "/configuration/llm";
    const errorRedirectTo = redirectTo.startsWith("/setup") ? "/setup/ai?" : "/configuration/llm?modal=openai&";

    const existing = readOpenAIConnection();
    const defaultServiceTier = getDefaultOpenAIServiceTier();
    const apiKey = parsed.apiKey?.trim();
    // The project and the organization the save ends with: the store keeps the
    // saved one when none is given, so the list is read for that one as well.
    const projectId = parsed.projectId || existing?.projectId || undefined;
    const organizationId = parsed.organizationId || existing?.organizationId || undefined;
    // The model a person changed with this save: "" for "Latest", undefined when the
    // form names none or the saved one.
    const submittedModel = parsed.defaultModel === LATEST_MODEL_OPTION ? "" : parsed.defaultModel || undefined;
    const newModel = submittedModel === (existing?.defaultModel ?? "") ? undefined : submittedModel;

    // The key the calls use, past the cache. A save with a new key replaces it and does not
    // ask the service for it, which can be out of reach. The error of the service stays out,
    // because it can quote the key.
    const savedKey = async () => {
      if (apiKey) return undefined;
      try {
        return (await getConfiguredOpenAIConnection(undefined, { forceRefresh: true }))?.apiKey;
      } catch {
        redirect(`${errorRedirectTo}error=${encodeURIComponent(UNVALIDATED_MESSAGE)}`);
      }
    };
    // Another person can change the connection while this save works with the one it
    // read. The key, the project and the organization count together, because the list
    // of models is theirs. The time of the last save shows every save that ended meanwhile,
    // also one of the key, which the row does not hold. Without a new key, a connection
    // that already is what this save writes is fine.
    const scopeOf = (...scope: Array<string | undefined>) => JSON.stringify(scope.map((part) => part || ""));
    const refuseWhenReplaced = async (keyAtStart: string | undefined) => {
      const key = await savedKey();
      const row = readOpenAIConnection();
      const current = scopeOf(key, row?.projectId, row?.organizationId);
      const unchanged =
        row?.lastValidatedAt === existing?.lastValidatedAt &&
        current === scopeOf(keyAtStart, existing?.projectId, existing?.organizationId);
      if (!unchanged && (apiKey || current !== scopeOf(keyAtStart, projectId, organizationId))) {
        redirect(`${errorRedirectTo}error=${encodeURIComponent(CONNECTION_REPLACED_MESSAGE)}`);
      }
    };

    // Validate the credential against the real OpenAI API BEFORE persisting
    // anything. `listAvailableOpenAIModels` validates the raw key directly (no
    // Nango dependency), so validating first lets us gate the Nango pointer
    // commit AND the DB write on a real success — an invalid key never leaves a
    // committed credential behind (previously the credential was synced to Nango
    // BEFORE this check, so a validation failure could still leave a readable
    // pointer).
    let availableModels: string[];
    let keyAtStart: string | undefined;

    try {
      keyAtStart = await savedKey();
      availableModels = await listAvailableOpenAIModels({
        apiKey: apiKey || keyAtStart,
        projectId,
        organizationId,
      });
    } catch (error) {
      // Our own words only: another text can quote the key, and an address is kept in logs.
      const message =
        error instanceof ModelListError ? error.message : UNVALIDATED_MESSAGE;
      redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);
    }

    if (newModel && !availableModels.includes(newModel)) {
      redirect(`${errorRedirectTo}error=${encodeURIComponent(modelNotListedMessage(newModel))}`);
    }

    if (!apiKey && !keyAtStart) {
      redirect(`${errorRedirectTo}error=${encodeURIComponent("Connect OpenAI before saving the OpenAI settings.")}`);
    }

    await changeConnection(async () => {
      await refuseWhenReplaced(keyAtStart);
      if (apiKey) {
        try {
          await syncOpenAIConnectionToNango({ apiKey, projectId, organizationId });
        } catch (error) {
          // Only the connector's two fixed sentences are safe to put in a URL.
          const unconfigured = "Configure the connection service first so OpenAI API requests can authenticate.";
          const unverified = "Nango credential verification failed: the readback value did not match the saved credential.";
          const reason = error instanceof Error ? error.message : undefined;
          if (reason === unverified) {
            // The sync has tried both cleanups and hides their errors. While the mark
            // "saved" stands, a call could use the unverified key, so it is cleared once
            // more, and a failure is said.
            try {
              await withBudget(
                getOpenAIDeps().nango.clearConnectionRecords("openai"),
                "the connection-service pointer clear did not complete",
              );
            } catch {
              redirect(
                `${errorRedirectTo}error=${encodeURIComponent(
                  "The OpenAI key was validated but could not be saved: the stored connection-service pointer could not be cleared, so an unverified credential might still resolve. Nothing was changed — retry.",
                )}`,
              );
            }
            await withBudget(
              clearOpenAIConnectionFromNango(),
              "the best-effort remote cleanup did not complete",
            ).catch(() => null);
          }
          const message = reason === unconfigured || reason === unverified
            ? reason
            : "The connection service did not accept the credential copy.";
          redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);
        }
      }

      // From here on nothing is waited for before the write.
      updateOpenAIConnection({
        projectId,
        organizationId,
        serviceTier: parsed.serviceTier || defaultServiceTier,
        // Empty means the latest model. A save that does not change the model writes the
        // one stored now, so it never ends a choice, also one made while it ran.
        defaultModel: newModel ?? readOpenAIConnection()?.defaultModel ?? "",
        availableModels,
        promptCachingEnabled: parsed.promptCachingEnabled !== undefined
          ? parsed.promptCachingEnabled === "on" || parsed.promptCachingEnabled === "true"
          : undefined,
      });
    }, errorRedirectTo);

    await getOpenAIDeps().createNotification({
      title: "OpenAI connected",
      body: "OpenAI API was successfully connected.",
      kind: "success",
      href: "/configuration/llm",
    });
    redirect(redirectTo);
  }

  async function clearConnection(): Promise<void> {
    await requireManage();
    await changeConnection(async () => {
      await clearOpenAIConnectionFromNango().catch(() => null);
      clearOpenAIConnection();
    });
    redirect("/configuration/llm/initial-setup");
  }

  return { saveConnection, clearConnection };
}
