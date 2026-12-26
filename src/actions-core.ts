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
import { ModelListError, modelListFailure } from "./latest-model";
import { LATEST_MODEL_OPTION } from "./model-rules";
import { CONNECTION_REPLACED_MESSAGE, modelNotListedMessage } from "./connection-messages";
import {
  clearOpenAIConnectionFromNango,
  getDefaultOpenAIServiceTier,
  getConfiguredOpenAIConnection,
  listAvailableOpenAIModels,
} from "./index";

/** The manage-permission gate both build sites inject. MUST fail closed. */
export type OpenAIManageGuard = () => Promise<void>;

const SAVE_FAILED = "The OpenAI key was not saved. Check the connection service and try again.";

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
    const { nango } = getOpenAIDeps();
    const previous = nango.getPrimarySavedConnection("openai");
    const existing = readOpenAIConnection();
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

    const apiKey = parsed.apiKey?.trim();
    // The project and the organization the save ends with: the store keeps the
    // saved one when none is given, so the list is read for that one as well.
    const projectId = parsed.projectId || existing?.projectId || undefined;
    const organizationId = parsed.organizationId || existing?.organizationId || undefined;
    // The model a person changed with this save: "" for "Latest", undefined when the
    // form names none or the saved one.
    const submittedModel = parsed.defaultModel === LATEST_MODEL_OPTION ? "" : parsed.defaultModel || undefined;
    const newModel = submittedModel === (existing?.defaultModel ?? "") ? undefined : submittedModel;

    const refuse = (message: string): never =>
      redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);

    if (!nango.isConfigured()) return refuse(SAVE_FAILED);
    let key = apiKey;
    if (!key) {
      try {
        key = (await getConfiguredOpenAIConnection(undefined, { forceRefresh: true }))?.apiKey;
      } catch {
        return refuse("Unable to validate the OpenAI API connection.");
      }
      if (!key || !previous) return refuse("OpenAI is not connected.");
    }

    let availableModels: string[];
    try {
      availableModels = await listAvailableOpenAIModels({ apiKey: key, projectId, organizationId });
    } catch (error) {
      return refuse(error instanceof ModelListError
        ? modelListFailure(error.status)
        : "Unable to validate the OpenAI API connection.");
    }

    if (newModel && !availableModels.includes(newModel)) {
      return refuse(modelNotListedMessage(newModel.replaceAll(key, "[API key]")));
    }

    const discard = async (record: NonNullable<typeof previous>) => {
      try {
        await nango.deleteConnection(record.providerConfigKey, record.connectionId);
      } catch {
        console.warn("Could not remove an unused OpenAI connection.");
      }
    };

    let next: NonNullable<typeof previous> | undefined;
    if (apiKey) {
      try {
        const providerConfigKey = nango.providerConfigKeys.openai;
        await nango.ensureIntegration({ provider: "openai", providerConfigKey, displayName: "Cinatra OpenAI" });
        next = { providerConfigKey, connectionId: `cinatra-openai-${crypto.randomUUID()}` };
        await nango.importConnection({ ...next, credentials: { type: "API_KEY", apiKey } });
      } catch {
        // The import may have succeeded before its reply was lost.
        if (next) await discard(next);
        return refuse(SAVE_FAILED);
      }
    }

    const current = readOpenAIConnection();
    if (
      nango.getPrimarySavedConnection("openai")?.connectionId !== previous?.connectionId ||
      current?.projectId !== existing?.projectId ||
      current?.organizationId !== existing?.organizationId
    ) {
      if (next) await discard(next);
      return refuse(CONNECTION_REPLACED_MESSAGE);
    }

    if (next) {
      try {
        await nango.saveConnectionRecord("openai", next, { multiple: false });
      } catch {
        // Either connection may now be in use.
        return refuse(SAVE_FAILED);
      }
    }
    updateOpenAIConnection({
      projectId,
      organizationId,
      serviceTier: parsed.serviceTier || getDefaultOpenAIServiceTier(),
      defaultModel: newModel ?? current?.defaultModel ?? "",
      availableModels,
      promptCachingEnabled: parsed.promptCachingEnabled !== undefined
        ? parsed.promptCachingEnabled === "on" || parsed.promptCachingEnabled === "true"
        : undefined,
    });
    if (next && previous) await discard(previous);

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
    await clearOpenAIConnectionFromNango().catch(() => null);
    clearOpenAIConnection();
    redirect("/configuration/llm/initial-setup");
  }

  return { saveConnection, clearConnection };
}
