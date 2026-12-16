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
    async list(options?: { prefix?: string; limit?: number; cursor?: string }) {
      const allKeys = [...entries.keys()]
        .filter((key) => live(key) && key.startsWith(options?.prefix ?? ""))
        .sort()
        .map((name) => ({ name }));
      const parsedOffset = options?.cursor ? Number.parseInt(options.cursor, 10) : 0;
      const start = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
      const limit = options?.limit ?? allKeys.length;
      const keys = allKeys.slice(start, start + limit);
      const next = start + keys.length;
      const list_complete = next >= allKeys.length;
      return {
        keys,
        list_complete,
        ...(list_complete ? {} : { cursor: String(next) }),
        cacheStatus: null,
      };
    },
  } as unknown as KVNamespace;
}
