import assert from "node:assert/strict";
import test from "node:test";
import { createSessions, isGuest } from "./authSession.js";
import { memory, tokens, webLocks } from "./authFixtures.test-helper.js";

test("migration imports compatible credentials once and drops the redundant profile", async () => {
  const storage = memory();
  const sessions = createSessions(storage);
  const pair = tokens();
  storage.setItem("accessToken", pair.access);
  storage.setItem("refreshToken", pair.refresh);
  storage.setItem("user", "unused");
  storage.setItem("theme", "dark");
  await sessions.initialise();
  const id = sessions.current();
  assert.ok(sessions.read(id).access === pair.access && sessions.read(id).refresh === pair.refresh);
  for (const key of ["accessToken", "refreshToken", "user"]) assert.ok(storage.getItem(key) === null);
  sessions.clear(id);
  storage.setItem("accessToken", pair.access);
  storage.setItem("refreshToken", pair.refresh);
  await sessions.initialise();
  assert.ok(isGuest(sessions.current()));
  assert.equal(storage.getItem("theme"), "dark");
});

test("mixed owners and malformed legacy storage fail closed", async () => {
  for (const access of [tokens(2).access, "invalid"]) {
    const storage = memory();
    storage.setItem("accessToken", access);
    storage.setItem("refreshToken", access === "invalid" ? "bad" : tokens().refresh);
    const sessions = createSessions(storage);
    await sessions.initialise();
    assert.ok(isGuest(sessions.current()));
  }
});

test("login validates both credentials and failed pair writes leave the old session intact", async () => {
  const storage = memory();
  const sessions = createSessions(storage);
  await sessions.initialise();
  const first = tokens();
  assert.throws(() => sessions.login(sessions.current(), first.access, tokens(2).refresh));
  const id = sessions.login(sessions.current(), first.access, first.refresh);
  const before = sessions.read(id);
  storage.setItem = () => { throw new Error("Storage full"); };
  assert.throws(() => sessions.rotate(id, before, sessions.replacement(before, tokens(1, 2))));
  assert.ok(sessions.read(id).refresh === first.refresh);
  assert.equal(sessions.read(id).version, 1);
});

test("storage notifications re-read the current identity and never adopt stale event data", async () => {
  const shared = memory();
  const events = new EventTarget();
  const a = createSessions(shared, events);
  const b = createSessions(shared, events);
  await a.initialise();
  const key = tokens();
  const old = a.login(a.current(), key.access, key.refresh);
  let seen;
  const stop = b.subscribe(() => { seen = b.current(); });
  a.clear(old);
  events.dispatchEvent(Object.assign(new Event("storage"), { key: "exam.auth.v1", newValue: old }));
  assert.ok(isGuest(seen));
  assert.throws(() => b.login(old, key.access, key.refresh));
  assert.throws(() => b.read(old));
  stop();
});

test("malformed stored records are unusable and expired legacy pairs are discarded", async () => {
  const storage = memory();
  const sessions = createSessions(storage);
  const expired = tokens(1, 1, true);
  storage.setItem("accessToken", expired.access);
  await sessions.initialise();
  assert.ok(isGuest(sessions.current()));
  const { access, refresh } = tokens();
  const id = sessions.login(sessions.current(), access, refresh);
  storage.setItem("exam.auth.v1." + id, "{");
  assert.equal(sessions.read(id), null);
});

test("competing transitions recheck ownership under one lock and reconcile abandoned records", async () => {
  const shared = memory();
  const locks = webLocks();
  const a = createSessions(shared, new EventTarget(), locks);
  const b = createSessions(shared, new EventTarget(), locks);
  await Promise.all([a.initialise(), b.initialise()]);
  const previous = a.current();
  const one = tokens();
  const two = tokens(2);
  const results = await Promise.allSettled([
    a.login(previous, one.access, one.refresh),
    b.login(previous, two.access, two.refresh),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const active = a.current();
  const orphan = "exam.auth.v1." + crypto.randomUUID();
  shared.setItem(orphan, "abandoned");
  await b.initialise();
  assert.ok(!shared.getItem(orphan));
  assert.ok(a.read(active));
  await a.clear(active);
  assert.equal(shared.length, 1);
});

test("an authentication attempt abandoned while waiting cannot commit", async () => {
  const locks = webLocks();
  const sessions = createSessions(memory(), new EventTarget(), locks);
  await sessions.initialise();
  const controller = new AbortController();
  const pair = tokens();
  const pending = sessions.login(sessions.current(), pair.access, pair.refresh, controller.signal);
  controller.abort();
  await assert.rejects(pending);
  assert.ok(isGuest(sessions.current()));
});

test("a later attempt in a second tab supersedes the first before either responds", async () => {
  const shared = memory();
  const locks = webLocks();
  const a = createSessions(shared, new EventTarget(), locks);
  const b = createSessions(shared, new EventTarget(), locks);
  await a.initialise();
  const earlier = await a.beginLogin(a.current(), new AbortController().signal);
  const later = await b.beginLogin(b.current(), new AbortController().signal);
  const one = tokens();
  const two = tokens(2);
  await assert.rejects(earlier(one.access, one.refresh), /Session changed/);
  assert.ok(isGuest(a.current()));
  const next = await later(two.access, two.refresh);
  assert.equal(a.read(next).userId, "2");
});

test("without Web Locks contention fails closed and a delayed clear preserves the new owner", async () => {
  const shared = memory();
  const a = createSessions(shared);
  const b = createSessions(shared);
  await a.initialise();
  const one = tokens();
  const id = a.login(a.current(), one.access, one.refresh);
  const writer = "exam.auth.v1.writer.other";
  shared.setItem(writer, Date.now() + 10000);
  const two = tokens(2);
  assert.throws(() => b.login(id, two.access, two.refresh), /Session changed/);
  shared.removeItem(writer);
  const next = b.login(id, two.access, two.refresh);
  await a.clear(id);
  assert.equal(a.read(next).userId, "2");
});

test("a blocked local store still respects the logout marker on a same-tab reload", async () => {
  const shared = memory();
  const events = new EventTarget();
  events.sessionStorage = memory();
  const a = createSessions(shared, events, webLocks());
  await a.initialise();
  const pair = tokens();
  const id = await a.login(a.current(), pair.access, pair.refresh);
  const fail = () => { throw new Error("Storage blocked"); };
  await createSessions({ ...shared, setItem: fail, removeItem: fail }, events, webLocks()).clear(id);
  assert.ok(isGuest(createSessions(shared, events).current()));
});

test("a delayed logout following account replacement cannot erase the new session", async () => {
  const storage = memory();
  const locks = webLocks();
  const a = createSessions(storage, new EventTarget(), locks);
  const b = createSessions(storage, new EventTarget(), locks);
  await a.initialise();
  const one = tokens();
  const old = await a.login(a.current(), one.access, one.refresh);
  const two = tokens(2);
  const next = await b.login(old, two.access, two.refresh);
  await a.clear(old);
  assert.equal(a.current(), next);
  assert.equal(a.read(next).userId, "2");
  assert.ok(!storage.getItem("exam.auth.v1." + old));
});
