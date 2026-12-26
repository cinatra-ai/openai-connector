/** Why a save was refused whose connection another person changed while it ran. */
export const CONNECTION_REPLACED_MESSAGE =
  "The connection was changed or disconnected meanwhile. Nothing was saved. Try again.";

/** Why a save was refused that chooses a model the key does not list. */
export const modelNotListedMessage = (model: string) =>
  `Nothing was saved: this OpenAI key does not list the model "${model}". Choose another default model.`;
