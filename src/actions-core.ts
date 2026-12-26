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
import { getOpenAIDeps, withBudget, type SealedSecret } from "./deps";
import { clearOpenAIConnection, readOpenAIConnection, sealOpenAIKey, updateOpenAIConnection } from "./connection-store";
import { ModelListError } from "./latest-model";
import { LATEST_MODEL_OPTION } from "./model-rules";
import {
  CONNECTION_REPLACED_MESSAGE,
  modelNotListedMessage,
  OPENAI_PARTIAL_SAVE_NOTICE_CODE,
  sanitizeConnectionServiceFailure,
} from "./partial-save-outcome";
import {
  clearOpenAIConnectionFromNango,
  getDefaultOpenAIServiceTier,
  getConfiguredOpenAIConnection,
  listAvailableOpenAIModels,
  syncOpenAIConnectionToNango,
} from "./index";

/** The manage-permission gate both build sites inject. MUST fail closed. */
export type OpenAIManageGuard = () => Promise<void>;

// All bundles share this chain in one process. It does not lock across processes.
const changeChain = Symbol.for("@cinatra-ai/openai-connector:connectionChanges");
const changeTimeout = "Another change to the OpenAI connection is still running. Nothing was changed. Try again.";

function changeConnection<T>(change: () => Promise<T>, errorRedirectTo: string): Promise<T> {
  const shared = globalThis as typeof globalThis & { [changeChain]?: Promise<void> };
  const previous = shared[changeChain] ?? Promise.resolve();
  const result = withBudget(previous, 30_000).then(change, () => {
    return redirect(`${errorRedirectTo}error=${encodeURIComponent(changeTimeout)}`);
  });
  // A timed out caller leaves, but the next change still waits for the running one.
  shared[changeChain] = Promise.allSettled([previous, result]).then(() => {});
  return result;
}

const openAIConnectionSchema = z.object({
  apiKey: z.string().optional(),
  projectId: z.string().optional(),
  organizationId: z.string().optional(),
  serviceTier: z.enum(["default", "flex", "priority"]).optional(),
  defaultModel: z.string().optional(),
  promptCachingEnabled: z.string().optional(),
});

async function removePointer() {
  const { nango } = getOpenAIDeps();
  const pointer = nango.getPrimarySavedConnection("openai");
  if (pointer) await withBudget(nango.removeConnectionRecord("openai", pointer.connectionId));
  return pointer;
}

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

    // The saved key: the one the calls use, which the connection service can hold while
    // the stored row still has a former one. A save with a new key replaces it and does
    // not ask the service, which can be out of reach.
    const savedKey = async () =>
      apiKey
        ? readOpenAIConnection()?.apiKey
        : // Past the cache, which can hold a key that was replaced.
          (await getConfiguredOpenAIConnection(undefined, { forceRefresh: true }))?.apiKey;
    // Another person can change the connection while this save works with the one it
    // read. The key, the project and the organization count together, because the list
    // of models is theirs. A connection that already is what this save writes is fine.
    const scopeOf = (...scope: Array<string | undefined>) => JSON.stringify(scope.map((part) => part || ""));
    const refuseWhenReplaced = async (keyAtStart: string | undefined) => {
      const key = await savedKey();
      const row = readOpenAIConnection();
      const current = scopeOf(key, row?.projectId, row?.organizationId);
      if (
        current !== scopeOf(keyAtStart, existing?.projectId, existing?.organizationId) &&
        current !== scopeOf(apiKey || keyAtStart, projectId, organizationId)
      ) {
        redirect(`${errorRedirectTo}error=${encodeURIComponent(CONNECTION_REPLACED_MESSAGE)}`);
      }
    };

    // Validate with OpenAI before importing or writing the key.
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
        error instanceof ModelListError ? error.message : "Unable to validate the OpenAI API connection.";
      redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);
    }

    if (newModel && !availableModels.includes(newModel)) {
      redirect(`${errorRedirectTo}error=${encodeURIComponent(modelNotListedMessage(newModel))}`);
    }

    const connectionServiceSyncFailure = await changeConnection(async () => {
      const { nango } = getOpenAIDeps();
      const storageError = "The OpenAI API key could not be stored. Nothing was changed.";
      let sealedApiKey: SealedSecret | undefined;
      let verified: Awaited<ReturnType<typeof syncOpenAIConnectionToNango>>;
      let syncFailure: string | null = null;
      const discardImport = () => {
        if (verified) void clearOpenAIConnectionFromNango(verified).catch(() => {});
      };
      if (apiKey) {
        await refuseWhenReplaced(keyAtStart);
        try {
          sealedApiKey = sealOpenAIKey(apiKey);
        } catch {
          redirect(`${errorRedirectTo}error=${encodeURIComponent(storageError)}`);
        }

        try {
          await removePointer();
        } catch {
          const message = "The OpenAI key was validated but could not be saved: the stored connection-service pointer could not be cleared, so an unverified credential might still resolve. Nothing was changed — retry.";
          redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);
        }

        try {
          verified = await syncOpenAIConnectionToNango({ apiKey, projectId, organizationId });
        } catch (error) {
          syncFailure = sanitizeConnectionServiceFailure(error instanceof Error ? error.message : undefined, apiKey);
        }
      } else {
        if (!keyAtStart) {
          redirect(`${errorRedirectTo}error=${encodeURIComponent("Connect OpenAI before saving the OpenAI settings.")}`);
        }
        await refuseWhenReplaced(keyAtStart);
      }

      try {
        updateOpenAIConnection({
          sealedApiKey,
          copyId: verified?.metadata.copyId,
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
      } catch (error) {
        if (!apiKey) throw error;
        discardImport();
        redirect(`${errorRedirectTo}error=${encodeURIComponent(storageError)}`);
      }

      if (verified) {
        try {
          await withBudget(nango.saveConnectionRecord("openai", verified, { multiple: false }));
        } catch (error) {
          syncFailure = sanitizeConnectionServiceFailure(error instanceof Error ? error.message : undefined, apiKey);
          discardImport();
        }
      }
      return syncFailure;
    }, errorRedirectTo);

    if (connectionServiceSyncFailure) {
      console.warn(
        "[openai-connector] the OpenAI key was validated and saved locally. " +
          `The connection-service copy could not be confirmed: ${connectionServiceSyncFailure}`,
      );
      await getOpenAIDeps().createNotification({
        title: "OpenAI connected — connection-service copy not confirmed",
        body:
          "The OpenAI API key was validated and saved on this instance, so OpenAI is usable now. " +
          "Copying it to the connection service did not complete, and the remote state could not be " +
          "confirmed — this instance now holds no verified connection-service credential for OpenAI, " +
          "and an unverified remote copy may or may not remain. " +
          `Reason: ${connectionServiceSyncFailure}. Check the connection service, then save the key ` +
          "again so the copy is re-made and verified.",
        kind: "warning",
        href: "/configuration/llm",
      });
    } else {
      await getOpenAIDeps().createNotification({
        title: "OpenAI connected",
        body: "OpenAI API was successfully connected.",
        kind: "success",
        href: "/configuration/llm",
      });
    }

    // A DEGRADED save must not land on the plain success target (codex round 1):
    // the wizard renders "OpenAI connection saved" off DB readiness and the
    // schema-config surface maps a clean success redirect to `banner:"saved"`, so
    // reusing it would make the partial outcome visible only in the notification
    // centre. The notice code rides the redirect; `runWrite` turns it into the
    // distinct warning banner, and the wizard's codes-only flash renders it.
    if (connectionServiceSyncFailure) {
      redirect(
        `${redirectTo}${redirectTo.includes("?") ? "&" : "?"}notice=${OPENAI_PARTIAL_SAVE_NOTICE_CODE}`,
      );
    }
    redirect(redirectTo);
  }

  async function clearConnection(): Promise<void> {
    await requireManage();
    const errorRedirectTo = "/configuration/llm?modal=openai&";
    await changeConnection(async () => {
      let previous;
      try {
        const { nango } = getOpenAIDeps();
        previous = await removePointer();
        if (!previous && (nango.isConfigured() || readOpenAIConnection()?.copyId)) {
          previous = { providerConfigKey: nango.providerConfigKeys.openai, connectionId: nango.connectionIds.openai };
        }
        clearOpenAIConnection();
      } catch {
        const message = "The OpenAI connection could not be removed. Try again.";
        redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);
      }
      if (previous) {
        try {
          await clearOpenAIConnectionFromNango(previous);
        } catch {
          const message = "OpenAI is disconnected here. The copy of the key at the connection service may still exist.";
          redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);
        }
      }
    }, errorRedirectTo);
    redirect("/configuration/llm/initial-setup");
  }

  return { saveConnection, clearConnection };
}
