export function mockKv(): KVNamespace {
  const entries = new Map<string, { value: string; expires?: number }>();
  const live = (key: string) => {
    const entry = entries.get(key);
    if (entry?.expires !== undefined && entry.expires <= Date.now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };
  return {
    async get(key: string, type?: string | { type?: string }) {
      const entry = live(key);
      if (!entry) return null;
      return (typeof type === "string" ? type : type?.type) === "json"
        ? JSON.parse(entry.value)
        : entry.value;
    },
    async put(
      key: string,
      value: string,
      options?: { expirationTtl?: number },
    ) {
      entries.set(key, {
        value,
        expires:
          options?.expirationTtl === undefined
            ? undefined
            : Date.now() + options.expirationTtl * 1000,
      });
    },
    async delete(key: string) {
      entries.delete(key);
    },
    async list(options?: { prefix?: string; limit?: number }) {
      const keys = [...entries.keys()]
        .filter((key) => live(key) && key.startsWith(options?.prefix ?? ""))
        .sort()
        .slice(0, options?.limit)
        .map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  } as unknown as KVNamespace;
}
