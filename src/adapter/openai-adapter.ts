import OpenAI from "openai";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
// LLM provider adapter relocation (llm-providers S4 — cinatra#1715): the OpenAI
// request-translation adapter now lives IN the openai-connector. Its telemetry
// log writer is the connector's OWN `writeOpenAILogFile` (the host round-trip
// through the `llm-provider-surface` capability is gone — the whole adapter is
// connector-local now). Zero behavior change: the connector's logging-enabled
// check + redaction still apply unchanged.
import { listAvailableOpenAIModels, writeOpenAILogFile } from "../index";
import { guardExits, withoutKey } from "../without-key";
import { answerUntilStop, stoppedError, streamStop } from "./stream-stop";
import { getOpenAIDeps } from "../deps";
import type {
  LlmProviderAdapter,
  LlmTool,
  LlmToolReference,
  LlmFunctionTool,
  LlmShellTool,
  LlmMcpServerTool,
  LlmWebSearchTool,
  LlmContainerSkillsTool,
  LlmSandboxExecutionTool,
  LlmToolCall,
  LlmFileReference,
  UploadFileInput,
  GenerateInput,
  StreamInput,
  FileInputGenerateInput,
  LlmResponse,
  LlmUsageData,
  LlmBatchSubmitInput,
  LlmBatchSubmitResult,
  LlmBatchResult,
  LlmBatchOutputLine,
  LlmBatchStatus,
  LlmBatchV2SubmitInput,
  LlmBatchV2SubmitResult,
  LlmBatchV2State,
  LlmBatchV2Outcome,
  LlmAttachmentInputSurface,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
// Native attachment emission is guarded; legacy behavior remains
// byte-identical when no resolvedAttachments are present. The openai value
// slices (provider-parts openai builders, the sandbox-execute tool name, the
// restricted skill-read surface) are inlined connector-side in `./adapter-floor`
// — PR-0 moved the TYPES to the ABI leaf; the connector supplies the VALUES.
import {
  openaiUserContent,
  resolvedAttachmentsPerMessage,
} from "./adapter-floor";
import { planMcpToolListErrorRecovery } from "./openai-mcp-error";
// Exec-plane S2 (cinatra#1707): per-model native-shell capability gate for the
// sandbox_execution translation (native `type:"shell"` vs function-tool
// fallback) — the same fact-set the chat runner / llm-bridge gates share.
import { openAiModelSupportsShell } from "./openai-model-capabilities";
import {
  DECLARED_DEFAULT_OPENAI_MODEL,
  effortFor,
  outputLimitFor,
  serviceTierFor,
  thinks,
} from "../model-rules";
// The contractual tool name ("sandbox_execute") — translation + dispatch key.
import { SANDBOX_EXECUTE_TOOL_NAME } from "./adapter-floor";
// The restricted named skill-read surface (singular-native-shell rule):
// skills-without-execution and native-shell-rejecting models read skill files
// through this function tool, never a privileged shell.
import {
  SKILL_FILE_READ_TOOL_NAME,
  SKILL_FILE_READ_PARAMETERS,
  skillFileReadDescription,
} from "./adapter-floor";
// Batch-v2 (cinatra#2396): the pure Batch-API ⟷ neutral-contract mappers.
import {
  OPENAI_BATCH_COMPLETION_WINDOW,
  OPENAI_BATCH_ENDPOINT,
  OPENAI_BATCH_INPUT_FILENAME,
  streamBatchOutputLines,
  toBatchInputJsonl,
  toNeutralBatchState,
  toNeutralBatchStatus,
  toNeutralOutcome,
} from "./openai-batch-v2";
import { BatchFailedError, BatchResultsNotReadyError, WebFetchUnavailableError } from "./adapter-errors";

/**
 * Structural mirror of the openai-connector's `OpenAIConnectionConfig`
 * (single-author canonical type stays connector-side; the capability ABI is
 * `unknown`-loose by contract, so this package narrows what it reads).
 */
export type OpenAILlmConnection = {
  apiKey?: string;
  projectId?: string;
  organizationId?: string;
  defaultModel?: string;
  serviceTier?: string;
  loggingEnabled?: boolean;
  promptCachingEnabled?: boolean;
  lastValidatedAt?: string;
  availableModels?: string[];
};
// Back-compat alias (this package re-exported the connector's name).
export type OpenAIConnectionConfig = OpenAILlmConnection;

// Request/response logging is the connector's OWN `writeOpenAILogFile`
// (imported from `../index`): logging-enabled check + Bearer redaction + log
// retention all apply unchanged. The host round-trip through the
// `llm-provider-surface` capability is gone now that the adapter is
// connector-local (llm-providers S4 — cinatra#1715).

const MAX_TOOL_RESULT_CHARS = 8000;
const MAX_FUNCTION_TOOLS = 128;

/**
 * The files a chat or agent attachment may hand to OpenAI as the provider's own
 * file reference, stated by the adapter so the host needs no rule of its own
 * (cinatra-ai/cinatra#5113). Plain data, checked by the host with
 * `validateLlmAttachmentInput`: every model named here takes PDF, plain text, Markdown,
 * CSV and JSON files and every `image/...` type, up to 32 MB each. OpenAI asks
 * for a model with image input for PDF and names no model for the others
 * (https://developers.openai.com/api/docs/guides/file-inputs, read on
 * 2026-12-25). GPT-4, GPT-4 Turbo, GPT-3.5 and gpt-oss are left out, because they
 * or some of their variants take text only, so the host says that such a model
 * cannot read the file. The host hands each such file back labelled
 * `openai_input_file`, the label this adapter selects resolved attachments by.
 * The host may reuse an uploaded file's reference for six hours.
 */
export const OPENAI_ATTACHMENT_INPUT: LlmAttachmentInputSurface = {
  rules: [
    {
      modelPrefixes: ["gpt-4o", "gpt-4.1", "gpt-5", "gpt-6", "gpt-7", "gpt-8", "gpt-9"],
      mimeTypes: [
        "application/pdf",
        "text/plain",
        "text/markdown",
        "text/csv",
        "application/json",
        "image/",
      ],
      maxBytes: 32 * 1024 * 1024,
      nativeKind: "openai_input_file",
      cacheTtlMs: 6 * 60 * 60 * 1000,
    },
  ],
};

// ---------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------

function createClient(connection: OpenAIConnectionConfig) {
  return new OpenAI({
    apiKey: connection.apiKey,
    organization: connection.organizationId,
    project: connection.projectId,
    maxRetries: 5, // default is 2; increase to handle 429 rate-limit bursts from parallel jobs
  });
}

// ---------------------------------------------------------------------------
// Tool translation
// ---------------------------------------------------------------------------

function isWebSearchTool(tool: LlmTool): tool is LlmWebSearchTool {
  return "type" in tool && tool.type === "web_search";
}

/** `web_fetch`: open the page at a given address (cinatra-ai/cinatra#7903). Read by its
 *  kind, so the connector also compiles against a host whose SDK does not know it yet. */
function isWebFetchTool(tool: LlmTool): boolean {
  return "type" in tool && (tool.type as string) === "web_fetch";
}

function isShellTool(tool: LlmTool): tool is LlmShellTool {
  return "type" in tool && tool.type === "shell";
}

function isMcpTool(tool: LlmTool): tool is LlmMcpServerTool {
  return "type" in tool && tool.type === "mcp";
}

/** Report this reduced attempt using caller identities, never transport data. */
function reportRemovedMcpTools(
  input: Pick<GenerateInput, "onToolsReduced">,
  serverLabels: readonly string[],
): void {
  if (!input.onToolsReduced) return;
  const removed: LlmToolReference[] = serverLabels
    .map((serverLabel) => ({ type: "mcp", serverLabel }));
  // The existing recovery classifier can retry an unchanged non-MCP toolbox.
  // Only an actual reduction is reported; its retry may still fail afterwards.
  if (removed.length > 0) input.onToolsReduced({ removed });
}

function isContainerSkillsTool(
  tool: LlmTool,
): tool is LlmContainerSkillsTool {
  return "type" in tool && tool.type === "container_skills";
}

function isSandboxExecutionTool(
  tool: LlmTool,
): tool is LlmSandboxExecutionTool {
  return "type" in tool && tool.type === "sandbox_execution";
}

/** JSON schema for the sandbox_execute function-tool fallback form. */
const SANDBOX_EXECUTE_FUNCTION_PARAMETERS = {
  type: "object" as const,
  properties: {
    commands: {
      type: "array",
      items: { type: "string" },
      description: "Shell commands to execute in the sandbox, in order.",
    },
    timeout_ms: {
      type: "number",
      description: "Optional per-batch timeout in milliseconds.",
    },
  },
  required: ["commands"],
  additionalProperties: false,
};

/**
 * Model-facing skill listing for the single native shell declaration: the
 * union of the sandbox tool's staged skills and every skill-delivery shell
 * tool's skill entries, deduped by path (staged entries win — they are what
 * the sandbox actually serves).
 */
function nativeShellSkillListing(
  sandboxTool: LlmSandboxExecutionTool,
  shellTools: LlmShellTool[],
): Array<{ name: string; description: string; path: string }> {
  const listing: Array<{ name: string; description: string; path: string }> = [];
  const seen = new Set<string>();
  for (const s of sandboxTool.stagedSkills ?? []) {
    const path = `/skills/${s.slug}`;
    if (seen.has(path)) continue;
    seen.add(path);
    listing.push({ name: s.slug, description: s.description, path });
  }
  for (const shell of shellTools) {
    for (const s of shell.skills) {
      if (seen.has(s.path)) continue;
      seen.add(s.path);
      listing.push({ name: s.name, description: s.description, path: s.path });
    }
  }
  return listing;
}


function isFunctionTool(tool: LlmTool): tool is LlmFunctionTool {
  return !("type" in tool) || tool.type === "function" || tool.type === undefined;
}

/**
 * Translate unified tools to OpenAI API format (exec-plane S2, cinatra#1707).
 * - LlmFunctionTool → { type: "function", name, description, parameters }
 * - LlmSandboxExecutionTool → the SINGLE native `{ type: "shell" }` entry for
 *   shell-capable models (skills listed from the staged snapshots + delivery
 *   shell tools), or the `sandbox_execute` function tool for models that
 *   reject the native shell.
 * - LlmShellTool (skill delivery):
 *     · merged into the single native shell when execution is authorized AND
 *       the model is shell-capable (reads run in the sandbox via /skills
 *       staging — the in-process reader no longer backs a shell surface);
 *     · otherwise (skills-but-not-execution, or model-rejects-native) emitted
 *       as the restricted `skill_file_read` NAMED function tool — never a
 *       privileged shell.
 *
 * SINGULAR-NATIVE-SHELL INVARIANT (enforced defensively here, including
 * against caller-supplied tools): OpenAI's native shell slot is singular and
 * every `shell_call` dispatches to the first shell tool, so this function
 * emits AT MOST ONE `type:"shell"` entry per request — and only for the
 * execution-authorized case.
 */
function translateTools(tools: LlmTool[], resolvedModel: string) {
  const defs: Record<string, unknown>[] = [];
  const shellCapable = openAiModelSupportsShell(resolvedModel);
  // Defensive singularity: only the FIRST sandbox_execution tool translates
  // (injection is idempotent, so >1 means caller-supplied duplicates).
  const sandboxTool = tools.find(isSandboxExecutionTool);
  const shellTools = tools.filter(isShellTool);
  const mergeSkillsIntoNativeShell = Boolean(sandboxTool) && shellCapable;
  let emittedNativeShell = false;
  let emittedSkillRead = false;
  let emittedWebSearch = false;

  for (const t of tools) {
    if (isWebSearchTool(t) || isWebFetchTool(t)) {
      // OpenAI opens a page with its web search too (the action `open_page`), and only
      // with a model that thinks, so a call with another model is refused.
      // https://developers.openai.com/api/docs/guides/tools-web-search, read on 2026-12-27.
      if (isWebFetchTool(t) && !thinks(resolvedModel)) {
        throw new WebFetchUnavailableError(
          "openai",
          `The model "${resolvedModel}" cannot open a web page. Choose a GPT-5 model or a newer one.`,
        );
      }
      if (emittedWebSearch) continue; // one tool serves both kinds
      emittedWebSearch = true;
      // OpenAI Responses API built-in tool — no execute handler needed; processed server-side.
      defs.push({ type: "web_search" });
    } else if (isShellTool(t)) {
      if (mergeSkillsIntoNativeShell) {
        // Skills ride the single native shell emitted for the sandbox tool
        // (staged read-only under /skills/<slug>); no second shell surface.
        continue;
      }
      // Skills-but-not-execution or model-rejects-native: restricted NAMED
      // function tool (never a privileged shell). One tool serves all skills.
      if (emittedSkillRead || t.skills.length === 0) continue;
      emittedSkillRead = true;
      defs.push({
        type: "function",
        name: SKILL_FILE_READ_TOOL_NAME,
        description: skillFileReadDescription(shellTools.flatMap((s) => s.skills)),
        parameters: SKILL_FILE_READ_PARAMETERS,
        strict: false,
      });
    } else if (isSandboxExecutionTool(t)) {
      if (t !== sandboxTool) continue; // defensive: at most one translates
      if (shellCapable) {
        if (emittedNativeShell) continue;
        emittedNativeShell = true;
        defs.push({
          type: "shell",
          environment: {
            type: "local",
            skills: nativeShellSkillListing(t, shellTools),
          },
        });
      } else {
        // Function-tool fallback: the model rejects the hosted shell; both
        // surfaces (execution + skill reads) are named function tools.
        defs.push({
          type: "function",
          name: SANDBOX_EXECUTE_TOOL_NAME,
          description: t.description,
          parameters: SANDBOX_EXECUTE_FUNCTION_PARAMETERS,
          strict: false,
        });
      }
    } else if (isMcpTool(t)) {
      defs.push({
        type: "mcp",
        server_label: t.serverLabel,
        server_url: t.serverUrl,
        ...(t.headers ? { headers: t.headers } : {}),
        ...(t.authorization ? { authorization: t.authorization } : {}),
        ...(t.serverDescription ? { server_description: t.serverDescription } : {}),
        ...(t.allowedTools ? { allowed_tools: t.allowedTools } : {}),
        // Approval vocabulary translation (llm-providers S2, #1713 AC2).
        // OpenAI's declared `approval` capability honours both values:
        //   approval_required        → require_approval: "always"
        //   auto_execute / undefined → require_approval: "never"
        // ALWAYS emitted: an omitted `require_approval` would let OpenAI's
        // server-side default ("always") decide, contradicting the ratified
        // `undefined` ⇒ `auto_execute` rule. The capability-keyed enforcement
        // for other providers (Anthropic's fail-closed refusal) lives in their
        // adapters; the post-#1707 adapter half re-homes this translation onto
        // the materializer-backed post-plane shapes.
        require_approval: t.approval === "approval_required" ? "always" : "never",
      });
    } else if (isContainerSkillsTool(t)) {
      // container_skills is an Anthropic-only delivery vehicle. OpenAI
      // skill delivery is the native shell tool; OpenAI must never receive
      // container_skills. Defensive skip to avoid mis-emitting it as a
      // broken function tool.
      continue;
    } else if (isFunctionTool(t)) {
      defs.push({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        strict: false,
      });
    } else {
      // A kind this connector does not know is refused before any request: sent as a
      // function it would have no name, and left out the model would miss it unsaid.
      throw new Error(`OpenAI cannot use a tool of the kind "${(t as { type: string }).type}".`);
    }
  }

  if (defs.length <= MAX_FUNCTION_TOOLS) return defs;
  // Over OpenAI's tool ceiling. Truncate ONLY generic function tools, and only
  // from the END — the capability surfaces (the single native shell,
  // sandbox_execute, skill_file_read, mcp, web_search) must SURVIVE. A blind
  // slice could drop the native shell, because the execution capability is
  // APPENDED last by injectExecutionCapability: the singular-native-shell
  // rule's "exactly one native shell" would silently become "none" while the
  // injected system cue still advertises the sandbox. Byte-identical for every
  // request at or under the ceiling (cinatra#1705 AC4).
  const isGenericFunctionTool = (d: Record<string, unknown>) =>
    d.type === "function" &&
    d.name !== SANDBOX_EXECUTE_TOOL_NAME &&
    d.name !== SKILL_FILE_READ_TOOL_NAME;
  let overflow = defs.length - MAX_FUNCTION_TOOLS;
  const kept: Record<string, unknown>[] = [];
  for (let i = defs.length - 1; i >= 0; i--) {
    if (overflow > 0 && isGenericFunctionTool(defs[i])) {
      overflow--;
      continue;
    }
    kept.push(defs[i]);
  }
  kept.reverse();
  return kept;
}

function findFunctionToolByName(tools: LlmTool[], name: string): LlmFunctionTool | undefined {
  return tools.filter(isFunctionTool).find((t) => t.name === name);
}

function findShellTool(tools: LlmTool[]): LlmShellTool | undefined {
  return tools.find(isShellTool);
}

function findSandboxTool(
  tools: LlmTool[],
): LlmSandboxExecutionTool | undefined {
  return tools.find(isSandboxExecutionTool);
}

/** Shell-style outputs → the OpenAI shell_call_output wire shape. */
function toShellCallOutputs(
  outputs: Array<{
    stdout: string;
    stderr: string;
    outcome: { type: "exit"; exitCode: number } | { type: "timeout" };
  }>,
): Array<Record<string, unknown>> {
  return outputs.map((o) => ({
    stdout: o.stdout,
    stderr: o.stderr,
    outcome:
      o.outcome.type === "exit"
        ? { type: "exit", exit_code: o.outcome.exitCode }
        : { type: "timeout" },
  }));
}

/**
 * Dispatch the `sandbox_execute` FUNCTION-tool fallback form (exec-plane S2):
 * parse the model's `{commands, timeout_ms}` arguments, run them on the plane,
 * and JSON-encode shell-style outputs for the function_call_output.
 */
async function executeSandboxFunctionCall(
  tools: LlmTool[],
  args: Record<string, unknown>,
): Promise<string> {
  const sandboxTool = findSandboxTool(tools);
  if (!sandboxTool) {
    return JSON.stringify({ error: `Unknown tool: ${SANDBOX_EXECUTE_TOOL_NAME}` });
  }
  const commands = Array.isArray(args.commands)
    ? args.commands.filter((c): c is string => typeof c === "string")
    : [];
  if (commands.length === 0) {
    return JSON.stringify({ error: "sandbox_execute requires a non-empty `commands` array." });
  }
  const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : null;
  const outputs = await sandboxTool.execute({ commands, timeoutMs });
  return JSON.stringify(toShellCallOutputs(outputs));
}

/**
 * Dispatch the restricted `skill_file_read` NAMED function tool (exec-plane
 * S2, singular-native-shell rule): route the read-only command to the skill
 * shell tool's executor — catalog-snapshot-restricted by construction, never
 * the execution plane.
 */
async function executeSkillFileReadCall(
  tools: LlmTool[],
  args: Record<string, unknown>,
): Promise<string> {
  const shellTool = findShellTool(tools);
  if (!shellTool) {
    return JSON.stringify({ error: `Unknown tool: ${SKILL_FILE_READ_TOOL_NAME}` });
  }
  const command = typeof args.command === "string" ? args.command : "";
  if (!command) {
    return JSON.stringify({
      error: "skill_file_read requires a `command` string (cat/head/tail on /skills/<slug>/...).",
    });
  }
  const outputs = await shellTool.execute({
    commands: [command],
    timeoutMs: null,
    maxOutputLength: null,
  });
  const output = outputs[0];
  if (!output) return JSON.stringify({ error: "No output." });
  return output.outcome.type === "exit" && output.outcome.exitCode === 0
    ? output.stdout
    : JSON.stringify({ error: output.stderr || "skill_file_read failed." });
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function truncateResult(result: string): string {
  return result.length > MAX_TOOL_RESULT_CHARS
    ? result.slice(0, MAX_TOOL_RESULT_CHARS) + "\n...[truncated]"
    : result;
}

/**
 * gpt-5.5 splits its output into `message` items discriminated by a `phase`
 * field: internal deliberation arrives as phase="commentary" and the real
 * reply as phase="final_answer" — BOTH are type="message", so the item-type
 * guard alone cannot tell them apart and raw chain-of-thought leaked into the
 * user-visible reply (#1694). Only a final-answer message is user-visible;
 * commentary is dropped exactly like `reasoning`/`reasoning_summary` item
 * text. A message with NO phase at all stays visible — models and stream
 * shapes that predate the field must keep their current behavior.
 */
function isUserVisibleMessagePhase(phase: unknown): boolean {
  return phase == null || phase === "final_answer";
}

/**
 * Strip SDK-enriched fields (e.g. `parsed_arguments`, `parsed`) from a
 * response output item so it can safely be sent back as an input item.
 */
function sanitizeOutputItem(item: Record<string, unknown>): Record<string, unknown> {
  const { parsed_arguments, ...rest } = item as Record<string, unknown> & { parsed_arguments?: unknown };
  if (rest.type === "message" && Array.isArray(rest.content)) {
    rest.content = (rest.content as Record<string, unknown>[]).map(
      ({ parsed, ...contentRest }) => contentRest,
    );
  }
  return rest;
}

/** The request fields that depend on the model: output limit, effort and tier. */
function modelSettings(
  resolvedModel: string,
  input: Pick<GenerateInput, "maxTokens" | "reasoningEffort">,
  connection: OpenAIConnectionConfig,
): Record<string, unknown> {
  const effort = effortFor(resolvedModel, input.reasoningEffort);
  const tier = serviceTierFor(resolvedModel, connection.serviceTier);
  return {
    ...(input.maxTokens ? { max_output_tokens: outputLimitFor(resolvedModel, input.maxTokens) } : {}),
    ...(effort ? { reasoning: { effort } } : {}),
    ...(tier ? { service_tier: tier } : {}),
  };
}

/** How the provider ended a response, and why when it did not complete it: it cut the
 *  answer off, it failed, or the stream ended before it said more. */
function ending(response: unknown): { status: string; incompleteReason: string | null } {
  const { status = "completed", incomplete_details: details, error } = (response ?? {}) as {
    status?: string;
    incomplete_details?: { reason?: string } | null;
    error?: { code?: string } | null;
  };
  return {
    status,
    incompleteReason: status === "completed" ? null : (details?.reason ?? error?.code ?? status),
  };
}

type McpCallItem = { type?: string; id?: string; status?: string; output?: string | null; error?: unknown };

/** An MCP call that OpenAI ran to its end, with a result or an error. */
function isFinishedMcpCall(item: McpCallItem): boolean {
  return (
    item.type === "mcp_call" &&
    (item.status === "completed" || item.status === "failed" || item.output != null || item.error != null)
  );
}

async function executeFunctionTool(tool: LlmFunctionTool, args: Record<string, unknown>): Promise<string> {
  try {
    const result = await tool.execute(args);
    return JSON.stringify(result);
  } catch (error) {
    // Control-flow signals (e.g. HitlPauseSignal, BudgetExceededSignal) must
    // propagate out of the LLM loop so agentic-execution.ts can handle them.
    // They are identified by .name rather than instanceof to avoid a circular
    // dependency between llm and agent-builder.
    if (
      error instanceof Error &&
      (error.name === "HitlPauseSignal" || error.name === "BudgetExceededSignal")
    ) {
      throw error;
    }
    return JSON.stringify({ error: error instanceof Error ? error.message : "Tool execution failed." });
  }
}

// ---------------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------------

function extractOpenAIUsage(response: unknown): LlmUsageData | undefined {
  const usage = (response as { usage?: {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  } }).usage;
  if (!usage) return undefined;
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
    reasoningOutputTokens: usage.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Provider adapter
// ---------------------------------------------------------------------------

export function createOpenAIProviderAdapter(connection: OpenAIConnectionConfig): LlmProviderAdapter {
  const client = createClient(connection);
  const model = connection.defaultModel || DECLARED_DEFAULT_OPENAI_MODEL;
  const { apiKey } = connection;
  const log = (entry: Parameters<typeof writeOpenAILogFile>[0]) => writeOpenAILogFile({ ...entry, apiKey });

  const adapter: LlmProviderAdapter = {
    provider: "openai",
    defaultModel: model,

    // The attachment input this provider accepts, stated by the adapter so the
    // host needs no rule of its own (cinatra-ai/cinatra#5113). Plain data; a host
    // below SDK ABI 2.11.0 does not read it and applies its own, equal rules.
    attachmentInput: OPENAI_ATTACHMENT_INPUT,

    // This adapter hands the tool `web_fetch` (open a page at a given address) to
    // its provider (cinatra-ai/cinatra#7903). The host refuses a call that offers
    // the tool to an adapter without this. Spread, so the connector also compiles
    // against a host whose SDK does not know the member yet.
    ...({ webFetch: true } as const),

    // -----------------------------------------------------------------------
    // generate — non-streaming, with optional multi-step tool loop
    // -----------------------------------------------------------------------
    async generate(input: GenerateInput): Promise<LlmResponse> {
      const resolvedModel = input.model || model;
      const maxSteps = input.maxSteps ?? 1;
      const logLabel = input.logLabel ?? "openai-generate";

      type InputItem = Record<string, unknown>;
      // Prepend prior conversation messages before the current prompt for resume support.
      const inputItems: InputItem[] = [];
      if (input.messages && input.messages.length > 0) {
        for (const m of input.messages) {
          inputItems.push({ role: m.role, content: m.content });
        }
      }
      inputItems.push({
        role: "user",
        content: openaiUserContent(input.prompt, input.resolvedAttachments),
      });

      const toolDefs = input.tools ? translateTools(input.tools, resolvedModel) : undefined;
      const mcpServerLabels = (input.tools ?? []).filter(isMcpTool).map((tool) => tool.serverLabel);

      let finalText: string | null = null;
      let response: Awaited<ReturnType<typeof client.responses.create>> | undefined;

      for (let step = 0; step < maxSteps; step++) {
        const requestBody: Record<string, unknown> = {
          model: resolvedModel,
          instructions: input.system,
          input: inputItems,
          ...(toolDefs && toolDefs.length > 0 ? { tools: toolDefs } : {}),
          ...modelSettings(resolvedModel, input, connection),
          ...(input.outputSchema
            ? { text: { format: { type: "json_schema", name: "response", schema: input.outputSchema } } }
            : {}),
          store: connection.promptCachingEnabled !== false,
        };

        await log({ label: `${logLabel}-step-${step + 1}`, kind: "request", body: requestBody });


        try {
          response = await client.responses.create({
            ...requestBody,
            model: resolvedModel,
            stream: false,
          } as Parameters<typeof client.responses.create>[0]);
        } catch (apiError) {
          // 424 means OpenAI could not enumerate the cinatra MCP server's hosted
          // tool list — the instance's public MCP URL was unreachable from the
          // provider (#500). In development that URL is often briefly down
          // (operator restarting a tunnel, local server cycle, etc.); per
          // injection rule skip #3 (MCP unavailable → graceful no-op) we retry
          // WITHOUT the MCP tool, but ONLY when other tools remain. Otherwise (a
          // production/stable URL, or MCP-only) we FAIL LOUD — but with a clear,
          // actionable error naming the unreachable URL instead of the opaque raw
          // 424. We do NOT silently drop the toolbox in production: a run meant to
          // use the cinatra tools would otherwise answer without them.
          // The host decides whether this is a development instance (its runtime-mode
          // service, bound in register.ts), never this file's own reading of the environment.
          const recovery = planMcpToolListErrorRecovery(
            apiError,
            requestBody.tools,
            getOpenAIDeps().isAppDevelopmentMode(),
          );
          if (recovery.kind === "retry") {
            console.warn("[openai] MCP tool enumeration failed (424) — retrying without MCP tool (dev)");
            reportRemovedMcpTools(input, mcpServerLabels);
            const retryBody: Record<string, unknown> = { ...requestBody, tools: recovery.toolsWithoutMcp };
            response = await client.responses.create({
              ...retryBody,
              model: resolvedModel,
              stream: false,
            } as Parameters<typeof client.responses.create>[0]);
          } else if (recovery.kind === "fail") {
            await log({
              label: `${logLabel}-step-${step + 1}`,
              kind: "response",
              body: { error: String(apiError), message: recovery.message },
            }).catch(() => {});
            // ES2017 lib lacks the ErrorOptions.cause type; attach it manually.
            const wrapped = new Error(recovery.message);
            (wrapped as { cause?: unknown }).cause = apiError;
            throw wrapped;
          } else {
            await log({
              label: `${logLabel}-step-${step + 1}`,
              kind: "response",
              body: { error: String(apiError), message: apiError instanceof Error ? apiError.message : undefined },
            }).catch(() => {});
            throw apiError;
          }
        }

        await log({ label: `${logLabel}-step-${step + 1}`, kind: "response", body: response }).catch(() => {});

        // A response that was cut off can end inside a tool call's arguments, so
        // none of its tool calls runs.
        const cutOff = ending(response).incompleteReason !== null;

        // Extract text and tool calls from response output
        const outputItems = (response as { output?: unknown[] }).output ?? [];
        let hasToolCalls = false;
        const toolResultsToAdd: InputItem[] = [];

        // First pass: extract text and collect tool results to execute
        for (const item of outputItems) {
          const typedItem = item as { type?: string; text?: string; call_id?: string; name?: string; arguments?: string };

          // Phase guard (#1694): gpt-5.5 commentary arrives as a `message`
          // item too — without it, "last output_text wins" was only
          // accidentally safe (final_answer happened to come last).
          if (typedItem.type === "message" && isUserVisibleMessagePhase((item as { phase?: unknown }).phase)) {
            const content = (item as { content?: Array<{ type?: string; text?: string }> }).content;
            if (content) {
              for (const part of content) {
                if (part.type === "output_text" && part.text) {
                  finalText = part.text;
                }
              }
            }
          }

          if (!cutOff && typedItem.type === "function_call" && typedItem.name && typedItem.call_id) {
            hasToolCalls = true;
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(typedItem.arguments || "{}");
            } catch {
              // Use empty args on parse failure
            }

            // Exec-plane S2 (cinatra#1707): the two dedicated named surfaces
            // dispatch first — they are NOT LlmFunctionTools, so the generic
            // lookup below can never find them.
            let result: string;
            if (typedItem.name === SANDBOX_EXECUTE_TOOL_NAME) {
              result = await executeSandboxFunctionCall(input.tools ?? [], args);
            } else if (typedItem.name === SKILL_FILE_READ_TOOL_NAME) {
              result = await executeSkillFileReadCall(input.tools ?? [], args);
            } else {
              const tool = findFunctionToolByName(input.tools ?? [], typedItem.name);
              result = tool ? await executeFunctionTool(tool, args) : JSON.stringify({ error: `Unknown tool: ${typedItem.name}` });
            }
            toolResultsToAdd.push({
              type: "function_call_output",
              call_id: typedItem.call_id,
              output: truncateResult(result),
            });
          }

          // Handle native shell tool calls. Exec-plane S2 (cinatra#1707,
          // singular-native-shell rule): the single native shell is bound to
          // the EXECUTION session when a sandbox tool is present — every
          // shell_call dispatches to it (skill reads run in-sandbox via the
          // /skills staging). The legacy skill-shell fallback only serves
          // requests with no sandbox tool (e.g. an in-flight conversation
          // replaying a shell_call from before the cutover).
          if (!cutOff && typedItem.type === "shell_call" && typedItem.call_id) {
            hasToolCalls = true;
            const sandboxTool = findSandboxTool(input.tools ?? []);
            const shellTool = findShellTool(input.tools ?? []);
            const action = (item as { action?: { commands?: string[]; timeout_ms?: number | null; max_output_length?: number | null } }).action;

            const executor = sandboxTool ?? shellTool;
            if (executor && action?.commands) {
              const outputs = await executor.execute({
                commands: action.commands,
                timeoutMs: action.timeout_ms,
                maxOutputLength: action.max_output_length,
              });

              toolResultsToAdd.push({
                type: "shell_call_output",
                call_id: typedItem.call_id,
                output: toShellCallOutputs(outputs),
              });
            }
          }
        }

        if (!hasToolCalls) {
          break;
        }

        // Push ALL output items first (including reasoning items), then tool results.
        // OpenAI requires reasoning items to precede any shell_call or function_call
        // that references them — pushing only the tool call item causes a 400 error.
        for (const item of outputItems) {
          inputItems.push(sanitizeOutputItem(item as InputItem));
        }
        for (const result of toolResultsToAdd) {
          inputItems.push(result);
        }
      }

      return {
        text: finalText,
        ...ending(response),
        rawBody: JSON.stringify({ text: finalText }),
        usage: extractOpenAIUsage(response),
        model: (response as { model?: string })?.model ?? undefined,
      };
    },

    // -----------------------------------------------------------------------
    // stream — streaming with multi-step tool loop
    // -----------------------------------------------------------------------
    async stream(input: StreamInput): Promise<void> {
      const resolvedModel = input.model || model;
      const maxSteps = input.maxSteps ?? 6;
      const logLabel = input.logLabel ?? "openai-stream";

      type InputItem = Record<string, unknown>;
      // Per-message resolved parts come from the single source of truth:
      // own resolvedAttachments; request-level fallback only on the last
      // user turn that carried none. Byte-identical when no parts apply.
      const streamEff = resolvedAttachmentsPerMessage(
        input.messages,
        input.resolvedAttachments,
      );
      const inputItems: InputItem[] = input.messages.map((m, i) => ({
        role: m.role,
        content:
          m.role === "user" && streamEff[i]
            ? openaiUserContent(m.content, streamEff[i])
            : m.content,
      }));

      const toolDefs = input.tools ? translateTools(input.tools, resolvedModel) : undefined;
      const mcpServerLabels = (input.tools ?? []).filter(isMcpTool).map((tool) => tool.serverLabel);

      const reportMcpCall = (item: unknown) => {
        const mc = item as { type?: string; id?: string; name?: string; server_label?: string; arguments?: string; output?: string };
        if (mc.type !== "mcp_call" || !mc.id || !mc.name) return;
        let args: Record<string, unknown> = {};
        try { args = mc.arguments ? JSON.parse(mc.arguments) : {}; } catch { /* keep empty */ }
        input.onToolCall({ id: mc.id, name: mc.name, arguments: args, serverLabel: mc.server_label });
        input.onToolResult({ id: mc.id, name: mc.name, result: mc.output ?? "", serverLabel: mc.server_label });
      };

      const answer = answerUntilStop(input);
      if (answer.stopped()) return input.onError(stoppedError());
      // After a stop a response can end without its last event, and then lacks the results
      // that came. So each finished call is reported from its own event, or else from the output.
      const reportMcpCallsAfterStop = (finished: McpCallItem[], output: unknown[]) => {
        const rest = (output as McpCallItem[]).filter(
          (item) => isFinishedMcpCall(item) && !finished.some((call) => call.id === item.id),
        );
        [...finished, ...rest].forEach(reportMcpCall);
      };
      const endStopped = (response: unknown) => {
        const usage = extractOpenAIUsage(response);
        if (usage) input.onUsageData?.(usage);
        input.onError(stoppedError());
      };

      for (let step = 0; step < maxSteps; step++) {
        answer.onStepStart(step + 1);

        const requestBody: Record<string, unknown> = {
          model: resolvedModel,
          instructions: input.system,
          input: inputItems,
          ...(toolDefs && toolDefs.length > 0 ? { tools: toolDefs } : {}),
          ...modelSettings(resolvedModel, input, connection),
          store: connection.promptCachingEnabled !== false,
        };

        await log({ label: `${logLabel}-step-${step + 1}`, kind: "request", body: requestBody });

        // Track pending tool calls during this step. Declared at STEP scope (used
        // after the attempt loop below) but RESET at the start of every attempt so
        // a retry-without-MCP (see the recovery block) starts from a clean slate.
        const pendingFunctionCalls: Array<{
          callId: string;
          name: string;
          arguments: string;
        }> = [];
        const pendingShellCalls: Array<{
          callId: string;
          commands: string[];
          timeoutMs: number | null;
          maxOutputLength: number | null;
        }> = [];
        let stepTextEmitted = false;
        let finalResponse: unknown;
        const finishedMcpCalls: McpCallItem[] = [];

        // Mirror the non-streaming 424 handling (#530 CodeRabbit follow-up):
        // `stream()` sends the SAME MCP-injected `tools` payload through
        // `client.responses.stream()`, so a hosted-MCP tool-list 424 (#500) must
        // be classified and either retried-WITHOUT-MCP (dev, other tools remain)
        // or rewritten to the typed `mcpUnreachable` error here too — otherwise a
        // streamed run leaks the raw 424 and misses the MCP remediation CTA. The
        // tool-enumeration 424 fails BEFORE any user-visible delta is emitted, so
        // re-issuing the stream with the MCP tool stripped and re-consuming from a
        // clean slate is safe (no double-emission). `attemptTools` is the payload
        // for the current attempt; a single dev retry sets it to the stripped set.
        let attemptTools = requestBody.tools;
        let recovered = false;
        attempt: for (let attempt = 0; ; attempt++) {
          // Reset per-attempt accumulators (a retry re-runs the whole step).
          pendingFunctionCalls.length = 0;
          pendingShellCalls.length = 0;
          stepTextEmitted = false;
          finishedMcpCalls.length = 0;

          const attemptBody: Record<string, unknown> = attemptTools
            ? { ...requestBody, tools: attemptTools }
            : requestBody;
          const stream = client.responses.stream({
            ...attemptBody,
            model: resolvedModel,
          } as Parameters<typeof client.responses.stream>[0]);
          // OpenAI runs an MCP call within one response, so each response has its own.
          const stop = streamStop(input.signal);
          const release = stop.follow(stream);

          let currentFunctionCallIndex = -1;
          // Track the parent output_item type so `response.output_text.delta`
          // events only emit to `onTextDelta` when the parent is a final
          // `message` — never when parent is `reasoning` or
          // `reasoning_summary`. Without this guard, gpt-5.5 reasoning summary
          // text leaks into the chat's user-visible reply. Set to
          // `"message"` by default so providers that don't emit
          // `response.output_item.added` (legacy streams, older Responses API
          // shapes) still produce text on `output_text.delta` as before.
          let currentOutputItemType: string = "message";
          // Track the parent item's `phase` as well: gpt-5.5 raw
          // chain-of-thought ("commentary") arrives as type="message" —
          // indistinguishable by item type from the real answer
          // (phase="final_answer") — so the type guard alone leaked it
          // verbatim into the reply (#1694). Default null (= no phase) keeps
          // the same legacy-stream fail-open behavior as the type default.
          let currentOutputItemPhase: unknown = null;

          // The response of a `response.incomplete` or `response.failed` event. The
          // SDK's `finalResponse()` takes only `response.completed` over, so without
          // this such an answer looks like one still in progress.
          let unfinishedResponse: unknown = null;

          let streamIterationError: Error | null = null;
          try {
            for await (const event of stream as AsyncIterable<ResponseStreamEvent>) {
              switch (event.type) {
                case "response.output_text.delta": {
                  // Only emit when the active output_item is a real
                  // user-visible message. Reasoning/reasoning_summary items
                  // also fire `output_text.delta` for their inner text, and
                  // gpt-5.5 commentary is a `message` item whose `phase`
                  // is not "final_answer" — dropping both here is the leak fix.
                  if (currentOutputItemType === "message" && isUserVisibleMessagePhase(currentOutputItemPhase)) {
                    stepTextEmitted = true;
                    answer.onTextDelta((event as { delta?: string }).delta ?? "");
                  }
                  break;
                }

                case "response.output_item.added": {
                  const addedItem = (event as { item?: { type?: string; phase?: unknown; call_id?: string; name?: string; action?: { commands?: string[]; timeout_ms?: number | null; max_output_length?: number | null } } }).item;
                  currentOutputItemType = addedItem?.type ?? "message";
                  currentOutputItemPhase = addedItem?.phase ?? null;
                  if (addedItem?.type === "function_call" && addedItem.call_id) {
                    currentFunctionCallIndex = pendingFunctionCalls.length;
                    pendingFunctionCalls.push({
                      callId: addedItem.call_id,
                      name: addedItem.name ?? "",
                      arguments: "",
                    });
                  }
                  if (addedItem?.type === "shell_call" && addedItem.call_id) {
                    pendingShellCalls.push({
                      callId: addedItem.call_id,
                      commands: addedItem.action?.commands ?? [],
                      timeoutMs: addedItem.action?.timeout_ms ?? null,
                      maxOutputLength: addedItem.action?.max_output_length ?? null,
                    });
                  }
                  break;
                }

                case "response.output_item.done": {
                  // Reset to default so a `response.output_text.delta` event
                  // that arrives BEFORE the next `output_item.added` (e.g. in
                  // legacy stream shapes that omit the added event for plain
                  // message items) is still treated as visible message text.
                  currentOutputItemType = "message";
                  currentOutputItemPhase = null;
                  const doneItem = (event as { item?: McpCallItem }).item;
                  if (doneItem?.type === "mcp_call" && doneItem.id) {
                    if (isFinishedMcpCall(doneItem)) finishedMcpCalls.push(doneItem);
                    stop.callEnded(doneItem.id);
                  }
                  break;
                }

                case "response.mcp_call_arguments.done": {
                  stop.callBegan(event.item_id);
                  break;
                }

                case "response.function_call_arguments.delta": {
                  const delta = (event as { delta?: string }).delta ?? "";
                  if (currentFunctionCallIndex >= 0 && pendingFunctionCalls[currentFunctionCallIndex]) {
                    pendingFunctionCalls[currentFunctionCallIndex].arguments += delta;
                  }
                  break;
                }

                case "response.function_call_arguments.done": {
                  // Function call arguments are complete — will execute after stream ends
                  break;
                }

                case "response.failed":
                case "response.incomplete": {
                  unfinishedResponse = event.response;
                  break;
                }

                case "error": {
                  if (answer.stopped()) break; // the end of the stream reports it
                  const errorMsg = (event as { message?: string }).message ?? "OpenAI stream error";
                  input.onError(new Error(errorMsg));
                  break;
                }
              }
            }
          } catch (error) {
            // The server's log is an exit of its own.
            streamIterationError =
              error instanceof Error ? withoutKey(error, apiKey) : new Error("OpenAI stream failed");
            if (!answer.stopped()) console.error(`[openai.ts] Stream iteration error at step ${step + 1}:`, streamIterationError.message, streamIterationError);
          } finally {
            release();
          }

          // Always attempt finalResponse() — even after a stream iteration error.
          // Native MCP calls suppress response.output_text.delta events; the text
          // lives only in finalResponse().output. If finalResponse() also fails,
          // then we have a real failure and should abort this step.
          let stepError: Error | null = streamIterationError;
          // `classifyError` is what we run the 424 classification against (the
          // raw provider error, so a 424 buried in finalErr is still detected).
          // `surfaceError` is what we hand to `input.onError` for the non-424
          // path — kept BYTE-IDENTICAL to the pre-#530 behavior:
          // `streamIterationError ?? new Error(msg)` (a fresh Error from the
          // message, never the raw finalErr object).
          let classifyError: unknown = streamIterationError;
          try {
            finalResponse = await stream.finalResponse();
            if (unfinishedResponse) finalResponse = unfinishedResponse;
            stepError = null;
          } catch (finalErr) {
            withoutKey(finalErr, apiKey);
            const msg = finalErr instanceof Error ? finalErr.message : "finalResponse() failed";
            if (!answer.stopped()) console.error(`[openai.ts] finalResponse() failed at step ${step + 1}:`, msg);
            const status = (finalErr as { status?: unknown } | null)?.status;
            stepError = streamIterationError ?? Object.assign(new Error(msg), status === undefined ? {} : { status });
            classifyError = streamIterationError ?? finalErr;
          }

          if (!stepError) break attempt; // success — fall through to output handling

          if (answer.stopped()) {
            // The stop ended the stream, or the connection broke while a call was still open.
            reportMcpCallsAfterStop(finishedMcpCalls, []);
            input.onError(stepError);
            recovered = true;
            break attempt;
          }

          // The attempt failed. Classify it as a hosted-MCP 424 against the
          // tools we actually sent. `none` (any non-424, or already retried) →
          // surface the original error and abort the step, exactly as before.
          const recovery =
            attempt === 0
              ? planMcpToolListErrorRecovery(
                  classifyError,
                  attemptTools,
                  getOpenAIDeps().isAppDevelopmentMode(),
                )
              : ({ kind: "none" } as const);

          if (recovery.kind === "retry") {
            console.warn("[openai] MCP tool enumeration failed (424) — retrying stream without MCP tool (dev)");
            reportRemovedMcpTools(input, mcpServerLabels);
            attemptTools = recovery.toolsWithoutMcp;
            continue attempt;
          }
          if (recovery.kind === "fail") {
            await log({
              label: `${logLabel}-step-${step + 1}`,
              kind: "response",
              body: { error: String(classifyError), message: recovery.message },
            }).catch(() => {});
            // ES2017 lib lacks the ErrorOptions.cause type; attach it manually.
            // Cause is the RAW provider 424 (classifyError), mirroring generate().
            const wrapped = new Error(recovery.message);
            (wrapped as { cause?: unknown }).cause = classifyError;
            input.onError(wrapped);
            recovered = true;
            break attempt;
          }
          // Not a recoverable hosted-MCP 424 — original behavior: surface the
          // pre-#530 `streamIterationError ?? new Error(msg)` error and stop.
          input.onError(stepError);
          recovered = true;
          break attempt;
        }
        if (recovered) break; // a real (non-recoverable) step error was surfaced
        await log({
          label: `${logLabel}-step-${step + 1}`,
          kind: "response",
          body: { status: (finalResponse as { status?: string }).status, output: (finalResponse as { output?: unknown }).output },
        });

        // Fallback: when native MCP tool calls are handled server-side by OpenAI, the
        // response.output_text.delta stream events may not fire even though text is present
        // in finalResponse().output. Extract and emit any un-streamed text now.
        //
        // Item-type + phase guard mirrors the streaming filter: ONLY
        // final-answer `message` items contain user-visible content.
        // `reasoning` / `reasoning_summary` / shell/function/mcp items AND
        // gpt-5.5 commentary messages (type="message", phase="commentary")
        // are dropped here to prevent internal reasoning text leaking into
        // the chat reply.
        if (!stepTextEmitted) {
          const outputItems = (finalResponse as { output?: unknown[] }).output ?? [];
          for (const item of outputItems) {
            const typedItem = item as { type?: string; phase?: unknown; content?: Array<{ type?: string; text?: string }> };
            if (typedItem.type === "message" && isUserVisibleMessagePhase(typedItem.phase) && Array.isArray(typedItem.content)) {
              for (const part of typedItem.content) {
                if (part.type === "output_text" && typeof part.text === "string" && part.text) {
                  answer.onTextDelta(part.text);
                  stepTextEmitted = true;
                }
              }
            }
          }
        }

        // Emit tool call/result events for native MCP calls handled server-side by OpenAI.
        // Each of them is complete in the final response, so they are reported from it once.
        {
          const outputItems = (finalResponse as { output?: unknown[] }).output ?? [];
          if (answer.stopped()) reportMcpCallsAfterStop(finishedMcpCalls, outputItems);
          else outputItems.forEach(reportMcpCall);
        }

        // Extract URL citations from text content annotations (web_search results)
        if (input.onCitations) {
          const outputItemsForCitations = (finalResponse as { output?: unknown[] }).output ?? [];
          const citations: Array<{ index: number; title: string; url: string }> = [];
          let citationIndex = 1;
          for (const item of outputItemsForCitations) {
            const typedItem = item as { type?: string; content?: Array<{ type?: string; annotations?: Array<{ type?: string; url?: string; title?: string }> }> };
            if (typedItem.type === "message" && Array.isArray(typedItem.content)) {
              for (const part of typedItem.content) {
                if (part.type === "output_text" && Array.isArray(part.annotations)) {
                  const seen = new Set<string>();
                  for (const ann of part.annotations) {
                    if (ann.type === "url_citation" && typeof ann.url === "string" && ann.url && !seen.has(ann.url)) {
                      seen.add(ann.url);
                      citations.push({ index: citationIndex++, title: ann.title ?? "", url: ann.url });
                    }
                  }
                }
              }
            }
          }
          if (citations.length > 0) {
            answer.onCitations(citations);
          }
        }

        answer.onStepEnd(step + 1);

        // The response was complete before the stop could end it.
        if (answer.stopped()) {
          endStopped(finalResponse);
          break;
        }

        // The answer was cut off or failed: the caller hears it as an error, because a stream
        // has no other way to say so. A tool call in it may be incomplete and does
        // not run.
        const { incompleteReason } = ending(finalResponse);
        if (incompleteReason !== null) {
          const usage = extractOpenAIUsage(finalResponse);
          if (usage) input.onUsageData?.(usage);
          input.onError(new Error(`OpenAI ended the answer before it was complete (${incompleteReason}).`));
          break;
        }

        // If there are no tool calls, we're done
        if (pendingFunctionCalls.length === 0 && pendingShellCalls.length === 0) {
          if (input.onUsageData) {
            const usage = extractOpenAIUsage(finalResponse);
            if (usage) input.onUsageData(usage);
          }
          break;
        }

        // Add assistant output items to input for next step
        const outputItems = (finalResponse as { output?: unknown[] }).output ?? [];
        for (const item of outputItems) {
          inputItems.push(sanitizeOutputItem(item as InputItem));
        }

        // Execute function tool calls
        for (const tc of pendingFunctionCalls) {
          if (answer.stopped()) break;
          const originalName = tc.name;
          const toolCallEvent: LlmToolCall = {
            id: tc.callId,
            name: originalName,
            arguments: {},
          };

          try {
            toolCallEvent.arguments = JSON.parse(tc.arguments || "{}");
          } catch {
            // Use empty args
          }

          input.onToolCall(toolCallEvent);

          // Exec-plane S2 (cinatra#1707): dedicated named surfaces first
          // (mirrors the generate loop — they are not LlmFunctionTools).
          let result: string;
          if (tc.name === SANDBOX_EXECUTE_TOOL_NAME) {
            result = await executeSandboxFunctionCall(
              input.tools ?? [],
              toolCallEvent.arguments,
            );
          } else if (tc.name === SKILL_FILE_READ_TOOL_NAME) {
            result = await executeSkillFileReadCall(
              input.tools ?? [],
              toolCallEvent.arguments,
            );
          } else {
            const tool = findFunctionToolByName(input.tools ?? [], tc.name);
            result = tool
              ? await executeFunctionTool(tool, toolCallEvent.arguments)
              : JSON.stringify({ error: `Unknown tool: ${originalName}` });
          }

          const truncated = truncateResult(result);

          input.onToolResult({
            id: tc.callId,
            name: originalName,
            result: truncated,
          });

          inputItems.push({
            type: "function_call_output",
            call_id: tc.callId,
            output: truncated,
          });
        }

        // Execute shell tool calls. Exec-plane S2 (cinatra#1707): the single
        // native shell dispatches to the sandbox tool when present (see the
        // generate loop's singular-native-shell note); legacy skill-shell
        // fallback only when no sandbox tool exists.
        for (const sc of pendingShellCalls) {
          if (answer.stopped()) break;
          const shellExecutor =
            findSandboxTool(input.tools ?? []) ?? findShellTool(input.tools ?? []);

          input.onToolCall({
            id: sc.callId,
            name: "shell",
            arguments: { commands: sc.commands },
          });

          if (shellExecutor) {
            const outputs = await shellExecutor.execute({
              commands: sc.commands,
              timeoutMs: sc.timeoutMs,
              maxOutputLength: sc.maxOutputLength,
            });

            const resultSummary = outputs.map((o) =>
              `stdout: ${o.stdout.slice(0, 500)}${o.stderr ? `\nstderr: ${o.stderr.slice(0, 200)}` : ""}`
            ).join("\n---\n");

            input.onToolResult({
              id: sc.callId,
              name: "shell",
              result: truncateResult(resultSummary),
            });

            inputItems.push({
              type: "shell_call_output",
              call_id: sc.callId,
              output: outputs.map((o) => ({
                stdout: o.stdout,
                stderr: o.stderr,
                outcome: o.outcome.type === "exit"
                  ? { type: "exit", exit_code: o.outcome.exitCode }
                  : { type: "timeout" },
              })),
            });
          }
        }

        // A stop while a tool of the caller ran: the tool is finished, and nothing follows.
        if (answer.stopped()) {
          endStopped(finalResponse);
          break;
        }
      }
    },

    // -----------------------------------------------------------------------
    // generateWithFileInput — for file_id references (OpenAI-specific)
    // -----------------------------------------------------------------------
    async generateWithFileInput(input: FileInputGenerateInput): Promise<LlmResponse> {
      const resolvedModel = input.model || model;
      const logLabel = input.logLabel ?? "openai-file-input";

      const requestBody = {
        model: resolvedModel,
        instructions: input.system,
        input: [
          {
            role: "user" as const,
            content: [
              { type: "input_text" as const, text: input.prompt },
              { type: "input_file" as const, file_id: input.fileId },
            ],
          },
        ],
        ...modelSettings(resolvedModel, input, connection),
        ...(input.outputSchema
          ? { text: { format: { type: "json_schema" as const, name: "response", schema: input.outputSchema } } }
          : {}),
      };

      await log({ label: logLabel, kind: "request", body: requestBody });

      const response = await client.responses.create({
        ...requestBody,
        stream: false,
      } as Parameters<typeof client.responses.create>[0]);

      await log({ label: logLabel, kind: "response", body: response });

      // Extract text from response. This site previously checked no item
      // type at all — it read output_text from ANY item and relied on the
      // final answer arriving last. Same message/phase guard as the other
      // three extraction sites (#1694): only final-answer `message` items
      // are user-visible.
      let text: string | null = null;
      const outputItems = (response as { output?: unknown[] }).output ?? [];
      for (const item of outputItems) {
        const typedItem = item as { type?: string; phase?: unknown; content?: Array<{ type?: string; text?: string }> };
        if (typedItem.type !== "message" || !isUserVisibleMessagePhase(typedItem.phase)) continue;
        const content = typedItem.content;
        if (content) {
          for (const part of content) {
            if (part.type === "output_text" && part.text) {
              text = part.text;
            }
          }
        }
      }

      return {
        text,
        ...ending(response),
        rawBody: JSON.stringify(response),
      };
    },

    // -----------------------------------------------------------------------
    // uploadFile — upload a file via OpenAI Files API
    // -----------------------------------------------------------------------
    async uploadFile(input: UploadFileInput): Promise<LlmFileReference> {
      const file = new File([new Uint8Array(input.content)], input.filename, { type: input.mimeType });
      const uploaded = await client.files.create({
        file,
        purpose: (input.purpose ?? "user_data") as "assistants" | "fine-tune" | "batch" | "user_data" | "evals",
      });
      return { id: uploaded.id, provider: "openai" };
    },

    // -----------------------------------------------------------------------
    // deleteFile — delete an uploaded file
    // -----------------------------------------------------------------------
    async deleteFile(fileRef: LlmFileReference): Promise<void> {
      await client.files.delete(fileRef.id).catch(() => {
        // Silently ignore deletion failures (file may already be gone)
      });
    },

    // -----------------------------------------------------------------------
    // listModels — list available models from OpenAI
    // -----------------------------------------------------------------------
    async listModels(): Promise<string[]> {
      // Through the one read of the list that everybody shares.
      return listAvailableOpenAIModels({ ...connection, apiKey });
    },

    // -----------------------------------------------------------------------
    // submitBatch
    // Convert each LlmBatchRequest into a JSONL line of the documented
    // OpenAI batch input shape, upload the file with purpose: "batch", then
    // create the batch against /v1/chat/completions with a 24h window.
    // -----------------------------------------------------------------------
    async submitBatch(input: LlmBatchSubmitInput): Promise<LlmBatchSubmitResult> {
      const jsonl = input.requests
        .map((req) => JSON.stringify({
          custom_id: req.customId,
          method: "POST",
          url: "/v1/chat/completions",
          body: req.body,
        }))
        .join("\n");
      const buffer = Buffer.from(jsonl, "utf-8");
      const file = new File([new Uint8Array(buffer)], "batch-input.jsonl", {
        type: "application/jsonl",
      });
      const uploaded = await client.files.create({
        file,
        purpose: "batch",
      });
      const batch = await client.batches.create({
        input_file_id: uploaded.id,
        endpoint: "/v1/chat/completions",
        completion_window: "24h",
        metadata: input.metadata ?? undefined,
      });
      return {
        batchId: batch.id,
        inputFileId: uploaded.id,
        status: batch.status as LlmBatchStatus,
      };
    },

    // -----------------------------------------------------------------------
    // retrieveBatch
    // Map the OpenAI batch retrieve response into the unified shape.
    // completed_at is unix-seconds; convert to ISO. Errors collapse to the
    // first message string for caller convenience (full error file is still
    // available via downloadBatchResults(error_file_id)).
    // -----------------------------------------------------------------------
    async retrieveBatch(batchId: string): Promise<LlmBatchResult> {
      const batch = await client.batches.retrieve(batchId);
      return {
        batchId: batch.id,
        status: batch.status as LlmBatchStatus,
        inputFileId: batch.input_file_id,
        outputFileId: batch.output_file_id ?? null,
        errorFileId: batch.error_file_id ?? null,
        completedAt: batch.completed_at
          ? new Date(batch.completed_at * 1000).toISOString()
          : null,
        errorMessage: batch.errors?.data?.[0]?.message ?? null,
      };
    },

    // -----------------------------------------------------------------------
    // downloadBatchResults
    // Pull the JSONL content for the given file id (output_file_id or
    // error_file_id), split by newline, and parse each row into the
    // unified LlmBatchOutputLine shape.
    // -----------------------------------------------------------------------
    async downloadBatchResults(fileId: string): Promise<LlmBatchOutputLine[]> {
      const response = await client.files.content(fileId);
      const text = await response.text();
      const lines = text.split("\n").filter((line) => line.trim().length > 0);
      return lines.map((line) => {
        const parsed = JSON.parse(line) as {
          custom_id: string;
          response?: { status_code: number; body: Record<string, unknown> };
          error?: { code: string; message: string };
        };
        return {
          customId: parsed.custom_id,
          response: parsed.response ?? null,
          error: parsed.error ?? null,
        };
      });
    },

    // -----------------------------------------------------------------------
    // cancelBatch
    // Cancel an in-progress batch and return its updated status.
    // -----------------------------------------------------------------------
    async cancelBatch(batchId: string): Promise<{ batchId: string; status: LlmBatchStatus }> {
      const batch = await client.batches.cancel(batchId);
      return {
        batchId: batch.id,
        status: batch.status as LlmBatchStatus,
      };
    },

    // -----------------------------------------------------------------------
    // Batch API v2 — the provider-NEUTRAL surface (cinatra#2396).
    //
    // The four v1 members above are UNCHANGED and stay that way: they are
    // shipped ABI, and the whole reason v2 is additive rather than a reshape is
    // that reshaping them would break every caller holding the OpenAI-canonical
    // contract. Core prefers this surface whenever it is declared and falls
    // back to those methods when it is not.
    //
    // `version: 2 as const` is written literally rather than value-imported
    // from the SDK leaf: under old-host/new-connector skew the host-resolved
    // `@cinatra-ai/sdk-extensions` may predate the constant, and a runtime
    // import would fail to resolve. The TYPE still pins it (the member is typed
    // `LlmBatchV2Surface` on `LlmProviderAdapter`), so drift is a compile error.
    //
    // NO FILE IDS CROSS THIS SURFACE. OpenAI's batch mechanism IS file-based,
    // so submit still uploads a JSONL input file and download still resolves
    // the output/error files — but all of that is INTERNAL: `submit` returns
    // `{batchId, status}` (never `inputFileId`), `retrieve` reports no file
    // ids, and `download` is addressed by BATCH id. A v2 consumer never learns
    // that a file existed.
    //
    // BYTE IDENTITY with the v1 leg is the load-bearing property here: the
    // JSONL this path uploads is, for the same descriptor, byte-for-byte what
    // core's v1 bridge renders (see `./openai-batch-v2`). The two legs must
    // bill and answer identically.
    // -----------------------------------------------------------------------
    batchV2: {
      version: 2 as const,

      async submit(input: LlmBatchV2SubmitInput): Promise<LlmBatchV2SubmitResult> {
        // Same construction as `submitBatch` above, one step earlier: the
        // native body is built from the neutral descriptor HERE instead of
        // arriving pre-rendered from the caller.
        const jsonl = toBatchInputJsonl(input.requests, model);
        const buffer = Buffer.from(jsonl, "utf-8");
        const file = new File([new Uint8Array(buffer)], OPENAI_BATCH_INPUT_FILENAME, {
          type: "application/jsonl",
        });
        const uploaded = await client.files.create({
          file,
          purpose: "batch",
        });
        const batch = await client.batches.create({
          input_file_id: uploaded.id,
          endpoint: OPENAI_BATCH_ENDPOINT,
          completion_window: OPENAI_BATCH_COMPLETION_WINDOW,
          // OpenAI HAS a native metadata slot, so best-effort tags survive the
          // round trip on this provider (they do not on Anthropic).
          metadata: input.metadata ?? undefined,
        });
        return {
          batchId: batch.id,
          status: toNeutralBatchStatus(batch.status),
        };
      },

      async retrieve(batchId: string): Promise<LlmBatchV2State> {
        return toNeutralBatchState(await client.batches.retrieve(batchId));
      },

      async download(batchId: string): Promise<LlmBatchV2Outcome[]> {
        // Retrieve FIRST — the file ids only exist on the batch object, and the
        // status decides whether asking for outcomes is meaningful at all.
        const batch = await client.batches.retrieve(batchId);
        const status = toNeutralBatchStatus(batch.status);
        if (status === "failed") {
          // TERMINAL, not retryable: a failed batch never acquires outcomes, so
          // the "not ready" sentinel here would invite a consumer to poll
          // forever.
          throw new BatchFailedError(
            "openai",
            batchId,
            batch.errors?.data?.[0]?.message ?? null,
          );
        }
        if (status !== "ended") {
          throw new BatchResultsNotReadyError("openai", batchId, status);
        }
        // BOTH streams: OpenAI splits success and failure across two files and
        // the neutral contract promises one merged outcome list. Either id can
        // legitimately be absent (an all-success batch writes no error file).
        const fileIds = [batch.output_file_id, batch.error_file_id].filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        );
        // SEQUENTIAL and STREAMED, not `Promise.all` + `.text()`: a large batch
        // writes hundreds of megabytes per file, and reading both at once as
        // whole strings would hold two files plus their parsed rows resident
        // together. Peak memory now tracks the outcome list, not the transport.
        const outcomes: LlmBatchV2Outcome[] = [];
        for (const fileId of fileIds) {
          const response = await client.files.content(fileId);
          for await (const row of streamBatchOutputLines(response)) {
            outcomes.push(toNeutralOutcome(row));
          }
        }
        return outcomes;
      },

      async cancel(batchId: string): Promise<LlmBatchV2State> {
        // OpenAI's cancel returns the full batch object, so the neutral state
        // is complete here — unlike the v1 `cancelBatch` above, whose contract
        // carries only `{batchId, status}`.
        return toNeutralBatchState(await client.batches.cancel(batchId));
      },
    },
  };
  // The one place through which an error of OpenAI reaches a caller.
  return guardExits(adapter, apiKey);
}

// Connection resolution (`getConfiguredOpenAIConnection`) is the connector's
// OWN function (see `../index`) — the registry builds the adapter via
// `createAdapter()` in `../register.ts`, which resolves the connector-local
// connection directly. The host round-trip through the `llm-provider-surface`
// capability is gone now that the adapter is connector-local (llm-providers
// S4 — cinatra#1715).
