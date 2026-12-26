type Pointer = { providerConfigKey: string; connectionId: string };

export function connectionService() {
  const copies = new Map<string, string>();
  let pointer: Pointer | null = null;
  const service = {
    copies,
    configured: true,
    failure: "",
    cachedKey: null as string | null,
    providerConfigKeys: { openai: "provider" },
    connectionIds: { openai: "workspace" },
    isNangoConfigured: (): boolean => service.configured,
    getPrimarySavedNangoConnection: () => pointer,
    async ensureNangoIntegration() {
      if (service.failure === "ensure") throw new Error("private failure");
    },
    async importNangoConnection(input: Pointer & { credentials: { apiKey: string }; connectorKey?: string }) {
      const { providerConfigKey, connectionId, credentials: { apiKey } } = input;
      if (service.failure === "before import") throw new Error(apiKey);
      copies.set(providerConfigKey + "/" + connectionId, apiKey);
      if (input.connectorKey) pointer = { providerConfigKey, connectionId };
      if (service.failure === "after import") throw new Error(apiKey);
    },
    async saveNangoConnectionRecord(_key: string, record: Pointer, options?: { multiple?: boolean }) {
      if (service.failure === "before record") throw new Error(record.connectionId);
      if (!pointer || options?.multiple === false) pointer = record;
      if (service.failure === "after record") throw new Error(record.connectionId);
    },
    async getNangoCredentials(provider: string, id: string, opts?: { forceRefresh?: boolean }): Promise<string | undefined> {
      if (!opts?.forceRefresh && service.cachedKey) return service.cachedKey;
      return copies.get(provider + "/" + id);
    },
    async deleteNangoConnection(provider: string, id: string) {
      const path = provider + "/" + id;
      if (service.failure === "delete") throw new Error(path + copies.get(path));
      copies.delete(path);
    },
    async clearNangoConnectionRecords() {
      pointer = null;
    },
    seed(key: string) {
      pointer = { providerConfigKey: "previous-provider", connectionId: crypto.randomUUID() };
      copies.set(pointer.providerConfigKey + "/" + pointer.connectionId, key);
      return pointer;
    },
  };
  return service;
}
