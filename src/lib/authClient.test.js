import test from "node:test";
import assert from "node:assert/strict";
import { createAuthClient } from "./authClient.js";
import { createSessions, isGuest } from "./authSession.js";
import { memory, tokens, webLocks } from "./authFixtures.test-helper.js";

const immediate = () => new Promise((resolve) => setTimeout(resolve, 0));
const refresh = "/accounts/token/refresh/";
const logout = "/accounts/logout/";
const profile = {
  id: 1, username: "sample", email: "sample@example.invalid", email_verified: true,
  has_gcse_paid_access: false, has_alevel_paid_access: false, has_unlimited_access: false,
  lifetime_unlocked: false, plan_type: "free", questions_remaining_today: 2,
  unlocked_subjects: ["alevel_physics"],
};

function reject(config, status) {
  const error = new Error("Synthetic failure");
  error.config = config;
  if (status) error.response = { status, data: status === 401 ? { code: "token_not_valid" } : {} };
  throw error;
}

async function setup(options = {}) {
  const storage = memory();
  const first = tokens(1, 1, options.expired, options.refreshExpired);
  if (!options.missing) storage.setItem("accessToken", first.access);
  storage.setItem("refreshToken", first.refresh);
  const locks = options.locks && webLocks();
  const sessions = createSessions(storage, new EventTarget(), locks);
  await sessions.initialise();
  const id = sessions.current();
  const calls = { refresh: 0, logout: 0, attempts: 0, replays: 0, revoked: 0 };
  let current = first;
  const adapter = async (config) => {
    const ok = (data) => ({ config, status: 200, data });
    if (config.url === refresh) {
      calls.refresh++;
      assert.ok(!config.headers.Authorization);
      assert.ok(JSON.parse(config.data).refresh === current.refresh);
      if (options.renew) return ok(await options.renew(config));
      if (options.wait) await options.wait.promise;
      current = tokens(1, calls.refresh + 1);
      return ok(current);
    }
    if (config.url === logout) {
      calls.logout++;
      if (options.logoutUnavailable) reject(config, 500);
      if (options.rejectLogout && calls.logout === 1) reject(config, 401);
      assert.ok(JSON.parse(config.data).refresh === current.refresh);
      assert.ok(config.headers.Authorization === "Bearer " + current.access);
      calls.revoked++;
      return ok(null);
    }
    calls.attempts++;
    if (config._retry) calls.replays++;
    if (options.handle) return ok(await options.handle(config));
    if (!config._retry && config.url !== "/accounts/user/") reject(config, 401);
    assert.ok(config.headers.Authorization === "Bearer " + current.access);
    return ok(profile);
  };
  const clientFor = (manager) => createAuthClient(manager, id, "https://example.invalid", adapter);
  const switchUser = () => {
    const next = tokens(2);
    return sessions.login(id, next.access, next.refresh);
  };
  return {
    storage, sessions, id, calls, switchUser, client: clientFor(sessions),
    other: () => clientFor(createSessions(storage, new EventTarget(), locks)),
  };
}

test("two successive 401s rotate the whole pair twice without changing identity", async () => {
  const { client, calls, sessions, id } = await setup();
  await client.api.get("/one");
  await client.api.get("/two");
  assert.equal(calls.refresh, 2);
  assert.equal(calls.replays, 2);
  assert.equal(sessions.current(), id);
  assert.equal(sessions.read(id).version, 3);
});

for (const mode of ["valid", "expired", "missing"]) {
  test("profile restoration with " + mode + " access", async () => {
    const { client, calls } = await setup({ [mode]: true });
    assert.equal((await client.profile()).id, 1);
    assert.equal(calls.refresh, mode === "valid" ? 0 : 1);
  });
}

test("overlapping and delayed 401s share a single renewal", async () => {
  const slow = Promise.withResolvers();
  const { client, calls } = await setup({ handle: async (config) => {
    if (config.url === "/slow" && !config._retry) await slow.promise;
    if (!config._retry) reject(config, 401);
    return profile;
  } });
  const pending = client.api.get("/slow");
  await Promise.all([client.api.get("/a"), client.api.get("/b")]);
  slow.resolve();
  await pending;
  assert.equal(calls.refresh, 1);
  assert.equal(calls.replays, 3);
});

test("two tabs re-read the version under a shared lock and respect logout", async () => {
  const { client, other, calls } = await setup({ locks: true, expired: true });
  const tab = other();
  await Promise.all([client.profile(), tab.profile()]);
  assert.equal(calls.refresh, 1);
  await tab.logout();
  await assert.rejects(client.profile(), /Session changed/);
});

test("logout during renewal invalidates immediately and revokes the returned pair", async () => {
  const wait = Promise.withResolvers();
  const { client, calls, sessions } = await setup({ wait });
  const pending = client.api.get("/one");
  await immediate();
  const done = client.logout();
  assert.ok(isGuest(sessions.current()));
  wait.resolve();
  await assert.rejects(pending, /Session changed/);
  await done;
  assert.equal(calls.replays, 0);
  assert.equal(calls.logout, 1);
  assert.equal(calls.revoked, 1);
  assert.ok(isGuest(sessions.current()));
});

test("expired access and rejected logout use a new matched pair for revocation", async () => {
  for (const option of ["expired", "rejectLogout"]) {
    const { client, calls } = await setup({ [option]: true });
    await client.logout();
    assert.equal(calls.refresh, 1);
    assert.equal(calls.logout, option === "expired" ? 1 : 2);
    assert.equal(calls.revoked, 1);
  }
});

test("old refresh success and rejection cannot replace or clear a new login", async () => {
  for (const fail of [true, false]) {
    const gate = Promise.withResolvers();
    const { client, sessions, calls, switchUser } = await setup({
      wait: gate,
      renew: fail ? async (config) => { await gate.promise; reject(config, 401); } : null,
    });
    const pending = client.api.post("/submit", {});
    await immediate();
    const next = switchUser();
    gate.resolve();
    await assert.rejects(pending, /Session changed/);
    assert.equal(calls.replays, 0);
    assert.equal(sessions.read(next).userId, "2");
  }
});

test("late POST success, 401 and other errors are discarded after an account switch", async () => {
  for (const status of [200, 401, 403, 500]) {
    const gate = Promise.withResolvers();
    const { client, switchUser, calls } = await setup({ handle: async (config) => {
      await gate.promise;
      if (status !== 200) reject(config, status);
      return { questions_remaining_today: 1 };
    } });
    const pending = client.api.post("/generate", {});
    await immediate();
    switchUser();
    gate.resolve();
    await assert.rejects(pending, /Session changed/);
    await assert.rejects(client.api.post("/late", {}), /Session changed/);
    assert.equal(calls.attempts, 1);
    assert.equal(calls.refresh, 0);
  }
});

test("late profile cannot resurrect a logged out account", async () => {
  const gate = Promise.withResolvers();
  const { client } = await setup({ handle: () => gate.promise });
  const pending = client.profile();
  await immediate();
  await client.logout();
  gate.resolve(profile);
  await assert.rejects(pending, /Session changed/);
});

test("network and server failures retain recoverable sessions and never replay a POST", async () => {
  for (const status of [0, 500]) {
    for (const stage of ["renew", "handle"]) {
      const { client, calls, sessions, id } = await setup({ [stage]: (c) => reject(c, status) });
      await assert.rejects(client.api.post("/submit", {}));
      assert.equal(sessions.current(), id);
      assert.equal(calls.attempts, 1);
      assert.equal(calls.replays, 0);
    }
  }
});

test("malformed, unchanged or mismatched rotation responses cannot be persisted", async () => {
  for (const data of [null, {}, { access: {} }, { access: tokens().access }, tokens(2),
    { ...tokens(1, 2), refresh: tokens(2).refresh }]) {
    const { client, calls, sessions, id } = await setup({ renew: () => data });
    await assert.rejects(client.api.get("/test"), /Invalid session renewal/);
    assert.equal(calls.replays, 0);
    assert.equal(sessions.read(id).version, 1);
  }
});

test("definitive refresh rejection signs out, repeated 401 stops after one retry", async () => {
  for (const stage of ["renew", "handle"]) {
    const { client, sessions, calls } = await setup({ [stage]: (c) => reject(c, 401) });
    await assert.rejects(client.api.get("/test"));
    assert.ok(isGuest(sessions.current()));
    assert.equal(calls.refresh, 1);
    assert.equal(calls.replays, stage === "renew" ? 0 : 1);
  }
});

test("public 401 never sends credentials or attempts renewal", async () => {
  const { client, calls } = await setup({ handle: (config) => {
    assert.ok(!config.headers.Authorization);
    reject(config, 401);
  } });
  await assert.rejects(client.api.post("/login", {}, { skipAuth: true }));
  assert.equal(calls.refresh, 0);
});

test("mismatched and partial profiles never become authenticated state", async () => {
  for (const data of [null, { id: 1 }, { ...profile, id: 2 },
    { ...profile, lifetime_unlocked: "false" }, { ...profile, unlocked_subjects: null }]) {
    const { client } = await setup({ handle: () => data });
    await assert.rejects(client.profile(), /Invalid account profile/);
  }
});

test("a temporary profile failure allows a successful retry with the same session", async () => {
  let recovering = false;
  const { client, sessions, id } = await setup({ handle: (config) => {
    if (!recovering) reject(config, 500);
    return profile;
  } });
  await assert.rejects(client.profile());
  recovering = true;
  assert.equal((await client.profile()).id, 1);
  assert.ok(sessions.owns(id));
});

test("unrecognised 401 does not replay a potentially completed POST", async () => {
  const { client, calls } = await setup({ handle: (config) => {
    throw Object.assign(new Error("Unknown rejection"), { config, response: { status: 401 } });
  } });
  await assert.rejects(client.api.post("/submit", {}));
  assert.equal(calls.refresh, 0);
  assert.equal(calls.attempts, 1);
});

test("expired refresh cannot renew a rejected access token", async () => {
  const { client, sessions, calls } = await setup({ refreshExpired: true });
  await assert.rejects(client.api.get("/test"));
  assert.ok(isGuest(sessions.current()));
  assert.equal(calls.refresh, 0);
});

test("another tab can sign out while a refresh is running without reviving the login", async () => {
  const wait = Promise.withResolvers();
  const { client, other, sessions, calls } = await setup({ wait, locks: true });
  const pending = client.api.get("/test");
  await immediate();
  await other().logout();
  wait.resolve();
  await assert.rejects(pending, /Session changed/);
  assert.equal(calls.replays, 0);
  assert.ok(isGuest(sessions.current()));
});

test("failed remote logout logs only a safe label and leaves the browser signed out", async (t) => {
  const messages = [];
  t.mock.method(console, "error", (...args) => messages.push(args));
  const { client, sessions } = await setup({ logoutUnavailable: true });
  await client.logout();
  assert.ok(isGuest(sessions.current()));
  assert.deepEqual(messages, [["Unable to revoke departing session (HTTP 500)"]]);
});

test("guest write failure still signs out, removes credentials and revokes independently", async () => {
  const { storage, sessions, client, id, calls } = await setup({ locks: true });
  const set = storage.setItem;
  storage.setItem = (key, value) => {
    if (key === "exam.auth.v1") throw new DOMException("Full", "QuotaExceededError");
    set(key, value);
  };
  const done = client.logout();
  assert.ok(!sessions.owns(id));
  await done;
  assert.equal(calls.revoked, 1);
  assert.ok(!storage.getItem("exam.auth.v1." + id));
  const reload = createSessions(storage);
  await reload.initialise();
  assert.ok(isGuest(reload.current()));
});

test("dispatch checks ownership after async interceptors on both original and replay", async () => {
  for (const replay of [false, true]) {
    const { client, calls, switchUser } = await setup();
    await assert.rejects(client.api.post("/submit", {}, {
      transformRequest: [(body) => {
        if (Boolean(calls.refresh) === replay) switchUser();
        return JSON.stringify(body);
      }],
    }), /Session changed/);
    assert.equal(calls.attempts, replay ? 1 : 0);
    assert.equal(calls.replays, 0);
  }
});

test("expired logout in another tab leaves the active exchange to revoke its replacement", async () => {
  const wait = Promise.withResolvers();
  const { client, other, calls, sessions } = await setup({ expired: true, locks: true, wait });
  const pending = assert.rejects(client.profile(), /Session changed/);
  await immediate();
  const done = other().logout();
  await immediate();
  const signedOut = isGuest(sessions.current());
  wait.resolve();
  await Promise.all([pending, done]);
  assert.ok(signedOut);
  assert.equal(calls.refresh, 1);
  assert.equal(calls.revoked, 1);
});

test("a bearer challenge alone cannot replay a POST with an uncertain outcome", async () => {
  const { client, calls } = await setup({ handle: (config) => {
    throw Object.assign(new Error("Unknown rejection"), {
      config, response: { status: 401, headers: { "www-authenticate": "Bearer" } },
    });
  } });
  await assert.rejects(client.api.post("/submit", {}));
  assert.equal(calls.attempts, 1);
  assert.equal(calls.refresh, 0);
});

test("denied credential removal cannot prevent independent remote revocation", async () => {
  const { client, storage, calls, sessions } = await setup({ locks: true });
  storage.removeItem = () => { throw new Error("Storage denied"); };
  await client.logout();
  assert.ok(isGuest(sessions.current()));
  assert.equal(calls.revoked, 1);
});

test("a response approved before a switch cannot authorise a later callback", async () => {
  const { client, switchUser } = await setup({ handle: () => ({}) });
  client.api.interceptors.response.use((response) => {
    switchUser();
    return response;
  });
  await client.api.post("/submit", {});
  assert.ok(!client.api.isCurrent());
});
