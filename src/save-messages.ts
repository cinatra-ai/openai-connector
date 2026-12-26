/** Why a save was refused whose connection another person changed while it ran. */
export const CONNECTION_REPLACED_MESSAGE =
  "Nothing was saved: the OpenAI key, project or organization was changed meanwhile. Reload the page and save again.";

/** Why a save was refused that chooses a model the key does not list. */
export const modelNotListedMessage = (model: string) =>
  `Nothing was saved: this OpenAI key does not list the model "${model}". Choose another default model.`;
