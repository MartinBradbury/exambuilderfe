// Synthetic, unsigned claims for testing client state transitions only.
export function tokens(user = 1, version = 1, expired = false, refreshExpired = false) {
  const make = (type, past) => {
    const payload = JSON.stringify({
      token_type: type, user_id: String(user), jti: version,
      exp: Math.floor(Date.now() / 1000) + (past ? -100 : 3000),
    });
    return "sample." + btoa(payload).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_") + ".sample";
  };
  return { access: make("access", expired), refresh: make("refresh", refreshExpired) };
}

export function memory() {
  const entries = new Map();
  return {
    get length() { return entries.size; },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, String(value)),
    removeItem: (key) => entries.delete(key),
  };
}

// Model independent lock names, including non-blocking acquisition.
export function webLocks() {
  const queues = new Map();
  return {
    request(name, options, work) {
      if (options.ifAvailable && queues.has(name)) return Promise.resolve(work(null));
      const result = (queues.get(name) || Promise.resolve()).then(() => work({ name }));
      const tail = result.catch(() => {}).finally(() => {
        if (queues.get(name) === tail) queues.delete(name);
      });
      queues.set(name, tail);
      return result;
    },
  };
}
