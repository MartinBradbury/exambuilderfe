// Optional offline browser regression. Run with Node 24 and a Chrome executable path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { build } from "vite";
import { STAGING_API_BASE_URL } from "../src/lib/apiEnv.js";
import { PRODUCTION_API_BASE_URL } from "../src/lib/productionApi.js";
import { tokens } from "../src/lib/authFixtures.test-helper.js";

const origin = "https://exam.invalid";
const chrome = process.argv[2];

async function compile() {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("VITE_")) delete process.env[key];
  }
  process.env.VITE_APP_ENV = "staging";
  process.env.VITE_API_BASE_URL = STAGING_API_BASE_URL;
  const result = await build({
    configLoader: "native", mode: "production", envDir: false, build: { write: false },
  });
  const js = result.output.filter((item) => item.type === "chunk").map((item) => item.code).join("");
  assert.ok(js.includes(STAGING_API_BASE_URL) && !js.includes(PRODUCTION_API_BASE_URL));
  return new Map(result.output.map((file) => [
    "/" + file.fileName, file.type === "chunk" ? file.code : file.source,
  ]));
}

async function openBrowser(t, respond) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "exam-c1-"));
  const child = spawn(chrome, [
    "--headless=new", "--no-first-run", "--disable-background-networking",
    "--disable-sync", "--disable-component-update", "--disable-extensions",
    "--no-default-browser-check", "--disable-gpu", "--host-resolver-rules=MAP * ~NOTFOUND",
    "--remote-debugging-port=0", "--user-data-dir=" + directory, "about:blank",
  ], { stdio: "ignore", windowsHide: true });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let socket;
  const pending = new Map();
  let counter = 0;
  function send(method, params = {}, sessionId) {
    const id = ++counter;
    const command = Promise.withResolvers();
    pending.set(id, command);
    socket.send(JSON.stringify({ id, method, params, sessionId }));
    return command.promise;
  }
  t.after(async () => {
    if (socket?.readyState === WebSocket.OPEN) send("Browser.close").catch(() => {});
    await Promise.race([exited, sleep(1500)]);
    if (child.exitCode === null) child.kill();
    socket?.close();
    if (realpathSync(directory) === directory && directory.startsWith(join(realpathSync(tmpdir()), "exam-c1-"))) {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const file = join(directory, "DevToolsActivePort");
  for (let i = 0; i < 100 && !existsSync(file); i++) await sleep(100);
  assert.ok(existsSync(file), "Chrome did not start");
  const [port, path] = readFileSync(file, "utf8").trim().split(/\r?\n/);
  socket = new WebSocket("ws://127.0.0.1:" + port + path);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Cannot connect to isolated Chrome"));
  });
  let unsafe = false;
  socket.onmessage = ({ data }) => {
    const event = JSON.parse(data);
    if (event.id) {
      const task = pending.get(event.id);
      pending.delete(event.id);
      if (event.error) task.reject(new Error("Browser command failed"));
      else task.resolve(event.result);
    }
    if (event.method === "Fetch.requestPaused") {
      const { requestId, request } = event.params;
      const response = respond(new URL(request.url), request.method);
      const { delay, ...reply } = response;
      Promise.resolve(delay).then(() =>
        send("Fetch.fulfillRequest", { requestId, ...reply }, event.sessionId)
      ).catch(() => {
        // Chrome discards intercepted requests cancelled by the application.
        if (!delay) unsafe = true;
      });
    }
    if (event.method === "Runtime.exceptionThrown") unsafe = true;
    if (event.method === "Runtime.consoleAPICalled" && event.params.args.some((arg) =>
      arg.type === "object" || /Bearer |sample\.|@example.invalid/.test(arg.value))) unsafe = true;
  };
  return async function tab() {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    await call("Runtime.enable");
    await call("Page.enable");
    await call("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    const evaluate = async (expression) =>
      (await call("Runtime.evaluate", { expression, returnByValue: true })).result.value;
    const wait = async (condition) => {
      for (let i = 0; i < 90; i++) {
        if (await evaluate(condition).catch(() => false)) return;
        await sleep(80);
      }
      throw new Error("Browser check timed out: " + condition);
    };
    const go = async (route) => {
      await call("Page.navigate", { url: origin + route });
      await wait("location.href === " + JSON.stringify(origin + route) + " || location.pathname === '/access-denied'");
    };
    return { evaluate, wait, go, checkConsole: () => assert.ok(!unsafe) };
  };
}

test("compiled session restoration and account isolation", { skip: !chrome, timeout: 60000 }, async (t) => {
  const files = await compile();
  let renewals = 0;
  let logouts = 0;
  let unavailable = false;
  let user = 1;
  let hold;
  const waitForRequest = async (request) => {
    await Promise.race([request.started.promise, sleep(4000, null, { ref: false }).then(() => {
      throw new Error("Expected mocked request for " + request.path);
    })]);
  };
  const pause = (path) => {
    hold = { path, started: Promise.withResolvers(), release: Promise.withResolvers() };
    return hold;
  };
  const tab = await openBrowser(t, (url, method) => {
    const path = url.pathname;
    let body = "";
    let responseCode = 200;
    let type = "application/json";
    if (url.origin === origin) {
      body = files.get(path) ?? files.get("/index.html");
      type = path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html";
    } else if (url.origin !== STAGING_API_BASE_URL) {
      responseCode = 404;
    } else if (method === "OPTIONS") {
      responseCode = 204;
    } else if (path === "/api/biology-curriculum-mode/") {
      body = JSON.stringify({ biology_curriculum_mode: "shared" });
    } else if (path === "/api/generate-questions/") {
      body = JSON.stringify({ questions: [{ question: "Synthetic essay", mark_scheme: [] }], session_id: 123 });
    } else if (path === "/api/mark-answer/") {
      body = JSON.stringify({ score: 1, out_of: 25, feedback: "Synthetic feedback" });
    } else if (path === "/accounts/token/refresh/") {
      body = JSON.stringify(tokens(user, ++renewals + 1));
    } else if (path === "/accounts/user/") {
      responseCode = unavailable ? 500 : 200;
      body = JSON.stringify(unavailable ? {} : {
        id: user, username: "mock" + user, email: "mock" + user + "@example.invalid",
        email_verified: true, unlocked_subjects: user === 1 ? ["gcse_science"] : [],
        questions_remaining_today: 2, has_gcse_paid_access: false, has_alevel_paid_access: false,
        lifetime_unlocked: false, has_unlimited_access: false, plan_type: "free",
      });
    } else if (path === "/accounts/logout/") {
      logouts++;
      responseCode = 205;
    } else if (["/accounts/login/", "/accounts/register/"].includes(path)) {
      body = JSON.stringify(tokens(user));
    } else body = "[]";
    const headers = {
      "Content-Type": type, "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "authorization, content-type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    const delayed = method === "POST" && path === hold?.path;
    if (delayed) hold.started.resolve();
    return {
      delay: delayed ? hold.release.promise : null,
      responseCode, body: Buffer.from(body).toString("base64"),
      responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
    };
  });

  const a = await tab();
  const denied = "location.pathname === '/access-denied'";
  const account = "!!document.querySelector('.account-root')";
  const signOut = "document.querySelector('.account-settingsModern__logout').click()";
  await a.go("/account");
  await a.wait(denied);
  const legacy = tokens(1, 1, true);
  await a.evaluate("localStorage.clear(); localStorage.accessToken=" + JSON.stringify(legacy.access) +
    "; localStorage.refreshToken=" + JSON.stringify(legacy.refresh) + "; sessionStorage.unrelated='kept'");
  await a.go("/account");
  await a.wait(account);
  assert.equal(renewals, 1);
  await a.go("/account");
  await a.wait(account);
  assert.equal(renewals, 1);
  unavailable = true;
  await a.go("/account");
  await a.wait("document.body.innerText.includes('Try again')");
  assert.ok(!await a.evaluate(account));
  unavailable = false;
  await a.evaluate("document.querySelector('main button').click()");
  await a.wait(account);

  const b = await tab();
  await b.go("/account");
  await b.wait(account);
  const resume = async (matching) => {
    const owner = matching ? "localStorage['exam.auth.v1']" : "'old-session'";
    await a.evaluate("history.pushState({usr:{authSessionId:" + owner +
      ",resumeSession:{sessionId:123,qualification:'GCSE_SCIENCE'}}},'', '/question-generator');" +
      "window.dispatchEvent(new PopStateEvent('popstate'))");
  };
  await resume(true);
  await a.wait("document.body.innerText.includes('session #123')");
  const checkout = "/account?checkout=success&qualification=GCSE_SCIENCE&attempt=example";
  await b.evaluate("localStorage.setItem('exam.checkout.'+localStorage['exam.auth.v1']+'.example'," +
    "JSON.stringify({qualification:'ALEVEL_PHYSICS',expires:Date.now()+60000}))");
  await a.go(checkout);
  await a.wait(account);
  assert.ok(await a.evaluate("!document.querySelector('.account-banner')"));
  await b.evaluate("localStorage.setItem('exam.checkout.'+localStorage['exam.auth.v1']+'.example'," +
    "JSON.stringify({qualification:'GCSE_SCIENCE',expires:Date.now()+60000}))");
  await a.go(checkout);
  await a.wait("document.body.innerText.includes('GCSE Science access is active.')");
  assert.ok(!await a.evaluate("document.body.innerText.includes('Payment received')"));

  await a.evaluate("history.pushState({usr:{authSessionId:localStorage['exam.auth.v1']," +
    "resumeSession:{sessionId:123,qualification:'ALEVEL_BIOLOGY',examBoard:'AQA',questionType:'ESSAY_25_MARK'}}}," +
    "'','/question-generator');window.dispatchEvent(new PopStateEvent('popstate'))");
  const button = (text) => "[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='" + text + "')";
  await a.wait("!!" + button("Generate Questions") + " && !" + button("Generate Questions") + ".disabled");
  await a.evaluate(button("Generate Questions") + ".click()");
  await a.wait("!!document.querySelector('textarea')");
  await a.evaluate("window.confirm=()=>true;window.alert=()=>window.staleAlert=true;" +
    "const field=document.querySelector('textarea');" +
    "Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Synthetic draft');" +
    "field.dispatchEvent(new Event('input',{bubbles:true}));" + button("Start 25-minute timer") + ".click()");
  const rotated = tokens(1, 10);
  await b.evaluate("const key='exam.auth.v1.'+localStorage['exam.auth.v1'];" +
    "localStorage[key]=JSON.stringify({...JSON.parse(localStorage[key]),version:10,..." + JSON.stringify(rotated) + "})");
  await a.wait("document.querySelector('.qg-essayTimer--running .qg-essayTimer__value')?.innerText==='24:59'");
  assert.ok(await a.evaluate("document.querySelector('textarea').value==='Synthetic draft'"));
  const marking = pause("/api/mark-answer/");
  await a.evaluate(button("Mark All Answers") + ".click()");
  await waitForRequest(marking);
  await b.evaluate(signOut);
  await Promise.all([a.wait(denied), b.wait(denied)]);
  marking.release.resolve();
  await sleep(150);
  assert.ok(!await a.evaluate("!!window.staleAlert"));
  assert.equal(logouts, 1);

  async function submit(page, route, abandon = false) {
    await page.go(route);
    await page.wait("!!document.querySelector('form')");
    await page.evaluate("for (const input of document.querySelectorAll('form input')) {" +
      "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input," +
      "input.type==='email'?'x@example.invalid':'syntheticExample');" +
      "input.dispatchEvent(new Event('input',{bubbles:true}))}");
    assert.ok(await page.evaluate("Array.from(document.querySelectorAll('input[type=password]')).every(i=>!i.hasAttribute('value'))"));
    await page.evaluate("document.querySelector('form').requestSubmit()");
    if (abandon) return;
    await page.wait("document.body.textContent.includes('mock" + user + "')");
  }
  for (const [route, next] of [["/login", "/register"], ["/register", "/login"]]) {
    const pendingAuth = pause("/accounts" + route + "/");
    await submit(b, route, true);
    await waitForRequest(pendingAuth);
    await b.evaluate("document.querySelector('a[href=\"" + next + "\"]').click()");
    await b.wait("location.pathname==='" + next + "' && !!document.querySelector('form')");
    pendingAuth.release.resolve();
    await sleep(150);
    assert.ok(await b.evaluate("localStorage['exam.auth.v1'].startsWith('guest-')"));
  }
  hold = null;
  user = 2;
  await submit(b, "/login");
  await a.wait("document.body.textContent.includes('mock2')");
  await a.go(checkout);
  await a.wait(account);
  assert.ok(await a.evaluate("!document.body.textContent.includes('mock1') && " +
    "!document.querySelector('.account-banner') && sessionStorage.unrelated==='kept'"));
  await resume(false);
  await a.wait("!!document.querySelector('.qg-choice-tile')");
  assert.ok(!await a.evaluate("document.body.innerText.includes('session #123')"));
  await a.go("/account");
  await a.wait(account);
  await a.evaluate(signOut);
  await a.wait(denied);
  user = 3;
  await submit(a, "/register");
  a.checkConsole();
});
