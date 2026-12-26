# OpenAI

Connect OpenAI so every agent in your workspace can run on GPT models. Holds your API key, default model, and service tier behind a single configured connection.

## Works with

- Cinatra AI platform
- OpenAI Responses API (GPT models; without a choice the newest Astra model) via your own API key

## Capabilities

- Run agents on the OpenAI Responses API with your own API key, project, and organization scope
- Pick the default OpenAI model and service tier used across the workspace
- Browse and filter the OpenAI models available to your key
- Validate the key with OpenAI and store it in Nango, which is required to save a key
- Write redactable request/response logs for debugging
- Read chat and agent attachments (PDF, plain text, Markdown, CSV, JSON and images up to 32 MB) as OpenAI files
- Full configuration, usage, and architecture docs in [docs/USAGE.md](docs/USAGE.md)
