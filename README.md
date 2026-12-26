# OpenAI

Connect OpenAI so every agent in your workspace can run on GPT models. Configure the connection service (Nango) before saving a key. Only Nango stores the key. Every save verifies a new copy in Nango before switching the connection and its settings together. A failed save leaves the current connection in place.

**Connected** means a connection is saved. If Nango cannot return the key, you can still view settings and disconnect. Ordered failover skips OpenAI until the key is available.

## Works with

- Cinatra AI platform
- OpenAI Responses API (GPT models; without a choice the newest Astra model) via your own API key

## Capabilities

- Run agents on the OpenAI Responses API with your own API key, project, and organization scope
- Pick the default OpenAI model and service tier used across the workspace
- Browse and filter the OpenAI models available to your key
- Validate the key with OpenAI and verify it in Nango before connecting
- Disconnect locally first, then delete the key from Nango. Logging and prompt caching preferences stay in place.
- Write redactable request/response logs for debugging
- Read chat and agent attachments (PDF, plain text, Markdown, CSV, JSON and images up to 32 MB) as OpenAI files
- Full configuration, usage, and architecture docs in [docs/USAGE.md](docs/USAGE.md)
