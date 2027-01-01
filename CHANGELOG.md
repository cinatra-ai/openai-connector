# Changelog

All notable changes to this project are documented here. This project adheres to
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

- Fixed: a stop ends the answer while it streams. A tool that OpenAI runs through MCP, and whose arguments were complete before the stop, is finished and reported first. Nothing else of the answer follows.
- Added: the host can read what is stored through `readStoredSettings`: the settings that are no secret and whether a key is stored, in the connector's own row or at the connection service. The key is never part of the answer and is not decrypted for it.
- Added: `readStoredOpenAISettings` gives the host the stored settings that are no secret, such as the service tier, the default model, the project, the organization and the time of the last check. They are there also when no key is stored or the stored one cannot be read. The key is never part of them.
- Added: the host can hand over a key that the environment supplies, through `storeEnvironmentKey`. The connector stores it if none is stored yet. A stored key stays, also one that cannot be read, unless the host asks to replace it. A key that the connection service holds always stays. A stored key that is not checked yet gets the check of a save.
- Added: the connector takes the host's tool `web_fetch`, which opens a web page at a given address, and states so with `webFetch`. OpenAI opens the page with its web search, once for a call that offers both tools. A call whose model does not think is refused with a sentence, because OpenAI opens pages with reasoning models only.
- Changed: The OpenAI connector now stores its own connection settings and encrypted API key. If you saved a key before this change, enter it once more.
- Changed: a connection without a chosen model uses the newest Astra model in OpenAI's own model list (`gpt-<version>-astra`; no preview or dated variant) for a call that names none. Each process reads the list with its first call and then once a day, and stores nothing. When the list cannot be read or holds no such model, the last answer for the same key in this process stays, and without one the declared default, now `gpt-6.3-astra`. A saved model stays a choice.
- Changed: a call is sent with the effort its caller names, else `medium`. A model that does not take that effort gets none.
- Changed: a caller's output limit means the answer. A model that thinks gets 25,000 tokens more for the thinking, up to its own maximum of 128,000. A call whose caller names no limit is sent without one.
- Changed: an answer that was cut off is reported: `status` and `incompleteReason` carry what OpenAI says, a stream ends with an error, and no tool call of such an answer runs.
- Added: the select for the default model on the setup page offers "Latest" with the model it stands for. A saved choice comes first, and "Latest" ends it.
- Changed: a save that does not change the model keeps the saved choice, also when the key does not list it. A new choice the key does not list is refused, and nothing is saved.
- Fixed: a save without a new key checks the model with the key the calls use. The connection service can hold another one than the stored row.
- Fixed: a save is refused when the key, the project or the organization was changed while it ran. A blank project or organization keeps the saved one, and the key is checked for that one.
- Changed: an error on the setup page is shown with our own sentence.
- Fixed: the setup page reads the saved key fresh, never a cached one. So the models on offer and the check of a save belong to a key another person has just saved, and a save is refused when the key changes meanwhile.
- Changed: the attachment statement covers GPT-4o, GPT-4.1 and every GPT model from version 5 to 9.
- Fixed: an answer that failed, or a stream that ended early, is reported as unfinished.
- Changed: an error of the model list is given in our own sentence.
- Fixed: an answer of the model list that cannot be read is an error. It no longer counts as an empty list.
- Fixed: a responses call goes out with the key its default model was found with, also when the key is replaced meanwhile.
- Fixed: a connection set to the flex tier runs GPT-6.2 and newer models on the standard tier, because OpenAI does not offer flex for them.
- Fixed: an error of a responses call carries the HTTP status.
- Added: the connector states through `readPricing` that asynchronous batch work of each model it offers costs half the synchronous rate. It states no text price: a host keeps taking that from a price a person entered or from its price list. A host that does not read the statement keeps its own batch rate.
- Security: requests to OpenAI (the model list and the responses calls) no longer carry the `X-Cinatra-MCP-*` headers of the instance's own MCP client, which held its client id and client secret. OpenAI never needed them. The connector no longer resolves the host service that builds them. A client secret stored on an instance while an earlier version was in use counts as known to the provider.
- Added: the provider adapter states `attachmentInput`, the files a chat or agent attachment may hand to OpenAI as a provider file: for models whose id starts with `gpt-5` or `gpt-4o`, PDF, plain text, Markdown, CSV, JSON and image files up to 32 MB, with the label `openai_input_file` and a six-hour reuse of an uploaded file. It equals the rule the host applies today, so behaviour does not change; a host below SDK ABI 2.11.0 does not read it and keeps its own rule.
- Added: the `cinatra.llmProvider` block declares `skillDeliveryTransport: "hosted_shell"`, the transport this connector's skills reach the model through. It equals the mapping core applies today, so behaviour does not change. The declaration needs SDK ABI 2.10.0, so `sdkAbiRange` is now `^2.10.0`.
- Changed: request/response body logging no longer writes through the connector's own `node:fs` writer. `writeOpenAILogFile` now hands an already-redacted entry to the host's `ctx.logger.capture(channel, entry)` port, and the reported log directory resolves through `ctx.logger.captureDirectory(channel)`; the host owns storage, directory placement and retention. Both port methods are optional and feature-detected, so a host below the SDK ABI floor that introduced them degrades logging to a no-op instead of failing activation. The connector keeps only the policy the host cannot own: the opt-in gate and the Authorization-header redaction. The hand-rolled retention module and the `./log-directory` export subpath (replaced by `./log-capture-channel`) are removed with the writer.
- Fixed: request/response body logging (`resolveLoggingEnabled`) now defaults OFF when the operator has never chosen a preference, in development as well as production. Previously an unset preference defaulted ON in development, writing prompts and completions to local disk with no explicit opt-in. An explicit stored preference (on or off) still always wins.
- Added the `getConfiguredAPIKey` reader to the `llm-provider-surface` registration (mirroring the anthropic connector), so the host's keyed credential fingerprint works on the OpenAI path. Without it a committed OpenAI setup stored a null fingerprint and tripped the fail-closed reopened-key flow on every commit.
- Reinstated the singular-native-shell provider-translation battery deleted from core (`src/__tests__/sandbox-provider-translation.test.ts`), driving the real adapter with scripted Responses-API shapes over both `generate` and `stream`.
- Fixed: at OpenAI's 128-tool ceiling the request-translation layer sliced the tools array blindly, which could drop the single native `shell` entry (the execution capability is appended last) while the injected system cue still advertised the sandbox. Truncation now removes only generic function tools, from the end; the native shell, `sandbox_execute`, `skill_file_read`, `mcp` and `web_search` entries always survive. Requests at or under the ceiling are byte-identical.
- Fixed: a save that is refused on the page of the providers returns to its window. The address had two question marks, so the window closed and the reason was lost.
- Added: the manifest states that the saved connection serves the whole installation (`installationWideConnectionKeys`).

## 0.1.9

- Removed the in-process `shellTools` capability, the Docker shell executor, and the "Local shell" configuration tab. Skill execution now runs on the core execution plane, so the connector is a pure credential/provider surface (part of the execution-plane cutover). The `@openai/agents` and `openai` SDK dependencies are dropped with the removed executor.

## 0.1.7

- Converted the connector to the schema-config surface: removed the custom React configuration pages; configuration now renders from a declared config schema and configures fully at runtime with no image rebuild.
- Declared the connector's supported Cinatra SDK ABI range so the in-instance compatibility badge reads Compatible.
