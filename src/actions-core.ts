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
import { readOpenAIConnection, updateOpenAIConnection } from "./connection-store";
import { connectionChanges, ConnectionChangeError, disconnect, savedPointer, saveSettings } from "./connection-changes";
import { ModelListError } from "./latest-model";
import { LATEST_MODEL_OPTION } from "./model-rules";
import {
  getDefaultOpenAIServiceTier,
  getConfiguredOpenAIConnection,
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
    const changes = connectionChanges();
    const start = changes.disconnects;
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
    const savedKey = async () => (await getConfiguredOpenAIConnection(undefined, { forceRefresh: true }))?.apiKey;
    // A replacement must work even when the previous key cannot be read.
    const identity = () => {
      const pointer = savedPointer();
      return JSON.stringify([changes.version, !!changes.replacing, pointer?.providerConfigKey, pointer?.connectionId]);
    };
    const scope = (project?: string, organization?: string) => JSON.stringify([project || "", organization || ""]);
    let original: string | undefined;
    const refuseWhenReplaced = async () => {
      const key = apiKey ? undefined : await savedKey();
      const row = readOpenAIConnection();
      const current = scope(row?.projectId, row?.organizationId);
      const unchanged = apiKey ? identity() === original : key === keyAtStart;
      if (unchanged && current === scope(existing?.projectId, existing?.organizationId)) return;
      if (current === scope(projectId, organizationId)) {
        const currentKey = apiKey ? await savedKey() : key;
        if (currentKey === (apiKey || keyAtStart)) return;
      }
      throw new ConnectionChangeError(
        "Nothing was saved: the OpenAI key, project or organization was changed meanwhile. Reload the page and save again.",
      );
    };

    // Validate with OpenAI before importing or writing the key.
    let availableModels: string[];
    let keyAtStart: string | undefined;

    try {
      if (apiKey) original = identity();
      else keyAtStart = await savedKey();
      if (!apiKey && !keyAtStart) throw new ModelListError("OpenAI is not connected.");
      availableModels = await listAvailableOpenAIModels({
        apiKey: apiKey || keyAtStart,
        projectId,
        organizationId,
      });
    } catch (error) {
      // Our own words only: another text can quote the key, and an address is kept in logs.
      const message = error instanceof ModelListError || error instanceof ConnectionChangeError
        ? error.message
        : "Unable to validate the OpenAI API connection.";
      redirect(`${errorRedirectTo}error=${encodeURIComponent(message)}`);
    }

    if (newModel && !availableModels.includes(newModel)) {
      fail(`Nothing was saved: this OpenAI key does not list the model "${newModel}". Choose another default model.`);
    }

    try {
      await saveSettings(start, apiKey, refuseWhenReplaced, () => {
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
      });
    } catch (error) {
      if (error instanceof ConnectionChangeError) fail(error.message);
      throw error;
    }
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
