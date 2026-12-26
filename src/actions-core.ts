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
import { ConnectionChangeError, disconnect, startSave, saveSettings } from "./connection-changes";
import { ModelListError } from "./latest-model";
import { LATEST_MODEL_OPTION } from "./model-rules";
import {
  getDefaultOpenAIServiceTier,
  listAvailableOpenAIModels,
} from "./index";

/** The manage-permission gate both build sites inject. MUST fail closed. */
export type OpenAIManageGuard = () => Promise<void>;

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

    const { nango } = getOpenAIDeps();
    const apiKey = parsed.apiKey?.trim();
    const fail = (message: string): never => redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);
    if (apiKey) {
      let configured = false;
      try {
        configured = nango.isConfigured();
      } catch {
        // The host may not have registered the service.
      }
      if (!configured) fail("Configure the connection service first so OpenAI API requests can authenticate.");
    }
    let warning: string;
    try {
      const start = await startSave(apiKey);
      const existing = start.settings;
      const projectId = parsed.projectId?.trim() || existing.projectId || "";
      const organizationId = parsed.organizationId?.trim() || existing.organizationId || "";
      const defaultModel = parsed.defaultModel === LATEST_MODEL_OPTION
        ? "" : parsed.defaultModel || existing.defaultModel || "";
      const availableModels = await listAvailableOpenAIModels({
        apiKey: start.apiKey, projectId, organizationId,
      });
      if ([projectId, organizationId, defaultModel, ...availableModels].some(value => value.includes(start.apiKey.trim()))) {
        throw new ModelListError("Unable to validate the OpenAI API connection.");
      }
      if (defaultModel && defaultModel !== existing.defaultModel && !availableModels.includes(defaultModel)) {
        throw new ModelListError(`Nothing was saved: this OpenAI key does not list the model "${defaultModel}". Choose another default model.`);
      }
      const caching = parsed.promptCachingEnabled;
      warning = await saveSettings(start, {
        projectId, organizationId, defaultModel,
        serviceTier: parsed.serviceTier ?? existing.serviceTier ?? getDefaultOpenAIServiceTier(),
        availableModels,
        lastValidatedAt: new Date().toISOString(),
      }, caching === undefined ? undefined : caching === "on" || caching === "true");
    } catch (error) {
      return fail(error instanceof ModelListError || error instanceof ConnectionChangeError
        ? error.message
        : "Unable to validate the OpenAI API connection.");
    }
    await getOpenAIDeps().createNotification({
      title: "OpenAI connected",
      body: "OpenAI API was successfully connected." + warning,
      kind: "success",
      href: "/configuration/llm",
    });
    redirect(redirectTo);
  }

  async function clearConnection(): Promise<void> {
    await requireManage();
    const errorRedirectTo = "/configuration/llm?modal=openai&";
    try {
      await disconnect();
    } catch (error) {
      if (!(error instanceof ConnectionChangeError)) throw error;
      redirect(`${errorRedirectTo}error=${encodeURIComponent(error.message)}`);
    }
    redirect("/configuration/llm/initial-setup");
  }

  return { saveConnection, clearConnection };
}
