import axios from "axios";
import { obsolete, usable } from "./authSession.js";
import { logRequestFailure } from "./requestErrors.js";

const refreshPath = "/accounts/token/refresh/";
const logoutPath = "/accounts/logout/";
const timeout = 15000;

function rejectedBearer(error) {
  const response = error.response;
  return response?.status === 401 && (
    response.data?.code === "token_not_valid" ||
    /^Bearer\b/i.test(response.headers?.["www-authenticate"] ?? "")
  );
}

function validProfile(data, owner) {
  const remaining = data?.questions_remaining_today;
  return Number.isSafeInteger(data?.id) && String(data.id) === owner &&
    typeof data.username === "string" && typeof data.email === "string" &&
    ["email_verified", "has_gcse_paid_access", "has_alevel_paid_access",
      "lifetime_unlocked", "has_unlimited_access"].every((field) => typeof data[field] === "boolean") &&
    ["free", "paid", "lifetime"].includes(data.plan_type) &&
    (remaining === null || (Number.isSafeInteger(remaining) && remaining >= 0)) &&
    Array.isArray(data.unlocked_subjects) &&
    data.unlocked_subjects.every((code) => typeof code === "string");
}

// A client belongs to one login, including callbacks retained by old components.
export function createAuthClient(sessions, id, baseURL, adapter) {
  const controller = new AbortController();
  const api = axios.create({
    baseURL,
    adapter(config) {
      checkOwner();
      return axios.getAdapter(adapter || axios.defaults.adapter)(config);
    },
  });
  api.isCurrent = () => sessions.owns(id) && !controller.signal.aborted;
  function invalidate() {
    if (!sessions.owns(id)) controller.abort();
  }
  const transport = axios.create({ baseURL, adapter, timeout });
  let renewing;
  let exchanging;
  let revoking;

  function checkOwner() {
    if (!api.isCurrent()) throw obsolete();
  }

  function read() {
    const credentials = sessions.read(id);
    if (!credentials) {
      sessions.clear(id);
      throw obsolete();
    }
    return credentials;
  }

  async function exchange(previous) {
    const { data } = await transport.post(refreshPath, { refresh: previous.refresh });
    return sessions.replacement(previous, data);
  }

  async function revoke(departing) {
    if (!usable(departing?.refresh, "refresh")) return;
    try {
      // Never pass logout through the generic 401 replay interceptor.
      const send = (pair) => transport.post(logoutPath, { refresh: pair.refresh }, {
        headers: { Authorization: "Bearer " + pair.access },
      });
      if (usable(departing.access, "access")) {
        try {
          await send(departing);
          return;
        } catch (error) {
          if (!rejectedBearer(error)) throw error;
        }
      }
      // A busy renewal owns revocation of its late replacement. Never
      // exchange the same refresh credential a second time in another tab.
      await sessions.revokeIfIdle(id, async () => send(await exchange(departing)));
    } catch (error) {
      logRequestFailure("Unable to revoke departing session", error);
    }
  }

  function renew(failedVersion) {
    if (!renewing) {
      renewing = sessions.exclusive(id, async () => {
        const previous = read();
        if (previous.version !== failedVersion && usable(previous.access, "access")) return previous;
        if (!usable(previous.refresh, "refresh")) {
          sessions.clear(id);
          throw obsolete();
        }
        try {
          exchanging = exchange(previous);
          const next = await exchanging;
          try {
            return await sessions.transition(() => sessions.rotate(id, previous, next));
          } catch (error) {
            if (!sessions.owns(id)) revoking = revoke(next);
            throw error;
          }
        } catch (error) {
          const latest = read();
          if (latest.version !== previous.version) return latest;
          if (error.response?.status === 401) sessions.clear(id);
          throw error;
        } finally {
          exchanging = null;
        }
      }).finally(() => { renewing = null; });
    }
    return renewing;
  }

  api.interceptors.request.use(async (config) => {
    if (config.skipAuth) return config;
    let credentials = read();
    if (!usable(credentials.access, "access")) credentials = await renew(credentials.version);
    checkOwner();
    config.signal = config.signal
      ? AbortSignal.any([controller.signal, config.signal])
      : controller.signal;
    config.authVersion = credentials.version;
    config.headers.Authorization = "Bearer " + credentials.access;
    return config;
  });

  api.interceptors.response.use((response) => {
    checkOwner();
    return response;
  }, async (error) => {
    checkOwner();
    const config = error.config;
    if (!config?.authVersion || config.skipAuth || error.response?.status !== 401 ||
        config.url === refreshPath || config.url === logoutPath) throw error;
    const current = read();
    const safeMethod = ["get", "head", "options"].includes(config.method);
    if (!rejectedBearer(error) || (!safeMethod && error.response.data?.code !== "token_not_valid")) {
      if (["user_inactive", "user_not_found"].includes(error.response.data?.code) &&
          current.version === config.authVersion) sessions.clear(id);
      throw error;
    }
    if (config._retry) {
      if (config.authVersion === current.version) sessions.clear(id);
      throw error;
    }
    if (current.version === config.authVersion) await renew(config.authVersion);
    checkOwner();
    return api({ ...config, _retry: true });
  });

  async function profile() {
    const { data } = await api.get("/accounts/user/", { timeout });
    if (!validProfile(data, read().userId)) throw new Error("Invalid account profile.");
    return data;
  }

  async function logout() {
    if (controller.signal.aborted) return;
    controller.abort();
    let departing;
    try {
      departing = sessions.read(id);
    } catch {
      // Storage may have become unavailable since the profile loaded.
    }
    const cleanup = sessions.clear(id);
    const remote = exchanging
      ? exchanging.then(() => revoking, () => revoke(departing))
      : revoke(departing);
    await Promise.all([cleanup, remote]);
  }

  return { api, profile, logout, invalidate };
}
