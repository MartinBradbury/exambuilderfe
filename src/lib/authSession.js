import { clearCheckouts } from "./checkout.js";
import { jwtDecode } from "jwt-decode";

// Only login/logout change the active identity. A late rotation cannot change
// this pointer, even if it races a different tab between checking and writing.
const HEAD = "exam.auth.v1";
const attemptKey = HEAD + ".attempt";
const legacyKeys = ["accessToken", "refreshToken", "user"];
const record = (id) => HEAD + "." + id;
const ended = (id) => HEAD + ".ended." + id;
const guest = () => "guest-" + crypto.randomUUID();
export const isGuest = (id) => !id || id.startsWith("guest-");
export const obsolete = () => new Error("Session changed.");

function claims(token, type) {
  if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  try {
    const data = jwtDecode(token);
    if (data.token_type === type && Number.isSafeInteger(data.exp) &&
        /^[1-9]\d*$/.test(String(data.user_id)) &&
        ["string", "number"].includes(typeof data.user_id)) return data;
  } catch {
    // Invalid local input. Only the server can authenticate a signed token.
  }
  return null;
}

export function usable(token, type) {
  return claims(token, type)?.exp * 1000 > Date.now();
}

function pair(access, refresh, version, partial = false) {
  const a = claims(access, "access");
  const r = claims(refresh, "refresh");
  if (a && r && String(a.user_id) !== String(r.user_id)) return null;
  if (!partial && (!usable(access, "access") || !usable(refresh, "refresh"))) return null;
  if (!a && !r) return null;
  return {
    version, userId: String((a || r).user_id),
    access: a ? access : null, refresh: r ? refresh : null,
  };
}

export function createSessions(storage, events, locks) {
  const listeners = new Set();
  // A failed persistent logout must never make this tab adopt the old login.
  let departed;
  try {
    departed = events?.sessionStorage?.getItem(HEAD + ".departed");
  } catch {
    // The per-tab fallback is optional.
  }
  function snapshot() {
    const id = storage.getItem(HEAD);
    if (!isGuest(id) && (id === departed || storage.getItem(ended(id)) || !storage.getItem(record(id)))) {
      return "guest-" + id;
    }
    return id;
  }
  function current() {
    try {
      return snapshot();
    } catch {
      return null;
    }
  }
  function transition(work) {
    if (locks) return exclusive("transition", work);
    // Best effort on older browsers. Announce a synchronous writer before
    // checking for competitors. Never wait for another tab on the UI thread.
    const prefix = HEAD + ".writer.";
    const key = prefix + crypto.randomUUID();
    storage.setItem(key, Date.now() + 20000);
    try {
      for (let i = storage.length - 1; i >= 0; --i) {
        const other = storage.key(i);
        if (other !== key && other?.startsWith(prefix)) {
          if (Number(storage.getItem(other)) > Date.now()) throw obsolete();
          remove(other);
        }
      }
      return work();
    } finally {
      remove(key);
    }
  }
  function remove(key) {
    try {
      storage.removeItem(key);
    } catch {
      // Reconcile interrupted removals on the next locked initialisation.
    }
  }
  function cleanup(id) {
    remove(record(id));
    try {
      clearCheckouts(storage, id);
      events?.sessionStorage?.removeItem("pendingCheckoutQualification." + id);
      if (storage.getItem(HEAD) !== id) remove(ended(id));
    } catch {
      // Checkout cleanup must never prevent sign-out.
    }
  }
  function reconcile() {
    // Without mutual exclusion an unreferenced record may be a pending login.
    if (!locks) return;
    const active = storage.getItem(HEAD);
    if (!isGuest(active) && snapshot() !== active) cleanup(active);
    for (let i = storage.length - 1; i >= 0; --i) {
      const key = storage.key(i);
      if (key?.startsWith(HEAD + ".") && key !== record(active) &&
          /^[0-9a-f-]{36}$/.test(key.slice(HEAD.length + 1))) remove(key);
    }
  }
  const owns = (id) => id === current();
  const notify = () => listeners.forEach((listener) => listener());
  const subscribe = (listener) => {
    listeners.add(listener);
    const sync = (event) => {
      // Re-read storage instead of adopting potentially stale event values.
      if (legacyKeys.includes(event.key) && current()) remove(event.key);
      if (event.key == null || event.key === HEAD || event.key.startsWith(HEAD + ".")) notify();
    };
    events.addEventListener("storage", sync);
    events.addEventListener("pageshow", sync);
    return () => {
      listeners.delete(listener);
      events.removeEventListener("storage", sync);
      events.removeEventListener("pageshow", sync);
    };
  };

  function activate(previous, credentials) {
    if (snapshot() !== previous) throw obsolete();
    const id = credentials ? crypto.randomUUID() : guest();
    if (credentials) storage.setItem(record(id), JSON.stringify(credentials));
    try {
      if (snapshot() !== previous) throw obsolete();
      storage.setItem(HEAD, id);
    } catch (error) {
      remove(record(id));
      throw error;
    }
    if (!isGuest(previous)) cleanup(previous);
    else if (previous?.startsWith("guest-")) remove(ended(previous.slice(6)));
    remove(attemptKey);
    departed = undefined;
    notify();
    return id;
  }

  function initialise() {
    if (snapshot() === null) {
      const legacy = pair(storage.getItem("accessToken"), storage.getItem("refreshToken"), 1, true);
      const viable = usable(legacy?.access, "access") || usable(legacy?.refresh, "refresh");
      activate(null, viable ? legacy : null);
    }
    // The guest pointer survives logout. Older tabs cannot re-import legacy keys.
    for (const key of legacyKeys) remove(key);
    reconcile();
    notify();
  }

  function read(id) {
    if (isGuest(id) || !owns(id)) throw obsolete();
    const raw = storage.getItem(record(id));
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!Number.isSafeInteger(data?.version) || data.version < 1) return null;
    const saved = pair(data.access, data.refresh, data.version, true);
    return saved?.userId === data.userId ? saved : null;
  }

  function beginLogin(previous, signal) {
    return transition(() => {
      if (signal.aborted || !owns(previous)) throw obsolete();
      const attempt = crypto.randomUUID();
      storage.setItem(attemptKey, attempt);
      return (access, refresh) => login(previous, access, refresh, signal, attempt);
    });
  }

  function login(previous, access, refresh, signal, attempt) {
    const credentials = pair(access, refresh, 1);
    if (!credentials) throw new Error("Invalid login credentials.");
    return transition(() => {
      if (signal?.aborted || (attempt && storage.getItem(attemptKey) !== attempt)) throw obsolete();
      return activate(previous, credentials);
    });
  }

  function clear(id) {
    if (isGuest(id)) return;
    const active = current();
    if (active && active !== id) return;
    departed = id;
    notify();
    // Mark this login alone, even while a transition in another tab is
    // finishing. A late credential write cannot undo this marker.
    try {
      storage.setItem(ended(id), "1");
    } catch {
      remove(record(id));
    }
    try {
      events?.sessionStorage?.setItem(HEAD + ".departed", id);
    } catch {
      // In-memory invalidation remains effective if both stores are blocked.
    }
    const forget = () => {
      try {
        if (storage.getItem(HEAD) === id) storage.setItem(HEAD, guest());
      } finally {
        cleanup(id);
        notify();
      }
    };
    try {
      return transition(forget)?.catch(() => cleanup(id));
    } catch {
      cleanup(id);
    }
  }

  function replacement(previous, data) {
    const next = pair(data?.access, data?.refresh, previous.version + 1);
    if (!next || next.userId !== previous.userId ||
        next.refresh === previous.refresh || next.access === previous.access) {
      throw new Error("Invalid session renewal.");
    }
    return next;
  }

  function rotate(id, previous, next) {
    const latest = read(id);
    if (latest?.version !== previous.version || latest.refresh !== previous.refresh) throw obsolete();
    storage.setItem(record(id), JSON.stringify(next));
    if (!owns(id)) {
      remove(record(id));
      throw obsolete();
    }
    return next;
  }

  function exclusive(id, work) {
    return locks ? locks.request(record(id), { signal: AbortSignal.timeout(20000) }, work) : work();
  }

  return {
    current, owns, subscribe, read, beginLogin, login, replacement, rotate, exclusive,
    initialise: () => transition(initialise),
    clear, transition,
    revokeIfIdle: (id, work) => locks
      ? locks.request(record(id), { ifAvailable: true }, (lock) => lock && work())
      : work(),
  };
}
