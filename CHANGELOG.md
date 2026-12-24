# Changelog

All notable changes to this project are documented here. This project adheres to
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

- Added: the connector states the prices of `gpt-5.5`, `gpt-5`, `gpt-4o` and `gpt-4o-mini` through `readPricing`: input, output and cached input per million tokens, and the batch multiplier. The numbers are those of core's own price table; a host that reads the statement uses it after a price a person entered and before its price list. A host that does not read it keeps its own prices.
- Security: requests to OpenAI (the model list and the responses calls) no longer carry the `X-Cinatra-MCP-*` headers of the instance's own MCP client, which held its client id and client secret. OpenAI never needed them. The connector no longer resolves the host service that builds them. A client secret stored on an instance while an earlier version was in use counts as known to the provider.
- Added: the provider adapter states `attachmentInput`, the files a chat or agent attachment may hand to OpenAI as a provider file: for models whose id starts with `gpt-5` or `gpt-4o`, PDF, plain text, Markdown, CSV, JSON and image files up to 32 MB, with the label `openai_input_file` and a six-hour reuse of an uploaded file. It equals the rule the host applies today, so behaviour does not change; a host below SDK ABI 2.11.0 does not read it and keeps its own rule.
- Added: the `cinatra.llmProvider` block declares `skillDeliveryTransport: "hosted_shell"`, the transport this connector's skills reach the model through. It equals the mapping core applies today, so behaviour does not change. The declaration needs SDK ABI 2.10.0, so `sdkAbiRange` is now `^2.10.0`.
- Changed: request/response body logging no longer writes through the connector's own `node:fs` writer. `writeOpenAILogFile` now hands an already-redacted entry to the host's `ctx.logger.capture(channel, entry)` port, and the reported log directory resolves through `ctx.logger.captureDirectory(channel)`; the host owns storage, directory placement and retention. Both port methods are optional and feature-detected, so a host below the SDK ABI floor that introduced them degrades logging to a no-op instead of failing activation. The connector keeps only the policy the host cannot own: the opt-in gate and the Authorization-header redaction. The hand-rolled retention module and the `./log-directory` export subpath (replaced by `./log-capture-channel`) are removed with the writer.
- Fixed: request/response body logging (`resolveLoggingEnabled`) now defaults OFF when the operator has never chosen a preference, in development as well as production. Previously an unset preference defaulted ON in development, writing prompts and completions to local disk with no explicit opt-in. An explicit stored preference (on or off) still always wins.
- Added the `getConfiguredAPIKey` reader to the `llm-provider-surface` registration (mirroring the anthropic connector), so the host's keyed credential fingerprint works on the OpenAI path. Without it a committed OpenAI setup stored a null fingerprint and tripped the fail-closed reopened-key flow on every commit.
- Reinstated the singular-native-shell provider-translation battery deleted from core (`src/__tests__/sandbox-provider-translation.test.ts`), driving the real adapter with scripted Responses-API shapes over both `generate` and `stream`.
- Fixed: at OpenAI's 128-tool ceiling the request-translation layer sliced the tools array blindly, which could drop the single native `shell` entry (the execution capability is appended last) while the injected system cue still advertised the sandbox. Truncation now removes only generic function tools, from the end; the native shell, `sandbox_execute`, `skill_file_read`, `mcp` and `web_search` entries always survive. Requests at or under the ceiling are byte-identical.

## 0.1.9

- Removed the in-process `shellTools` capability, the Docker shell executor, and the "Local shell" configuration tab. Skill execution now runs on the core execution plane, so the connector is a pure credential/provider surface (part of the execution-plane cutover). The `@openai/agents` and `openai` SDK dependencies are dropped with the removed executor.

## 0.1.7

- Converted the connector to the schema-config surface: removed the custom React configuration pages; configuration now renders from a declared config schema and configures fully at runtime with no image rebuild.
- Declared the connector's supported Cinatra SDK ABI range so the in-instance compatibility badge reads Compatible.
