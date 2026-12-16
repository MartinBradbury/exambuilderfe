import assert from "node:assert/strict";
import { test } from "node:test";
import { STAGING_API_BASE_URL } from "../src/lib/apiEnv.js";
import { PRODUCTION_API_BASE_URL } from "../src/lib/productionApi.js";
import { deployStaging } from "./deploy-staging.mjs";
import { verifyPublishedBuild } from "./verify-staging.mjs";

const id = "a".repeat(24);
const host = "exambuilder-staging.netlify.app";
const origin = "https://" + id + "--" + host;
const entry = "/assets/index.js";
const html = '<script src="/assets/index.js"></script>';
const hud = '<script src="/.netlify/scripts/hud?variant=public"></script>';

function simulate(options = {}) {
  const events = [];
  const env = { NETLIFY_AUTH_TOKEN: "synthetic", NETLIFY_SITE_ID: "stage", RUNNER_TEMP: "/tmp" };
  const assets = new Map([[entry, Buffer.from(options.local ?? STAGING_API_BASE_URL)]]);
  let published = "previous";
  let checks = 0;
  function run(command, args) {
    if (command === "sha256sum") {
      assert.deepEqual(args, ["--check", "/tmp/staging.sha256"]);
      events.push("checksum");
      if (++checks === options.failCheck) throw new Error("Checksum failure");
      return;
    }
    assert.equal(command, "/tmp/netlify/node_modules/.bin/netlify");
    assert.deepEqual(args.slice(0, -1), [
      "deploy", "--draft", "--no-build", "--json", "--dir=dist", "--site=stage",
    ]);
    events.push("draft");
    return JSON.stringify({ site_id: "stage", deploy_id: id, deploy_url: origin, ...options.draft });
  }
  async function request(url, init) {
    const api = "https://api.netlify.com/api/v1/sites/";
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer synthetic");
    if (init.method === "GET") {
      assert.equal(url, api + host);
      events.push("site");
      return Response.json({ id: options.site ?? "stage", published_deploy: { id: published } });
    }
    events.push("publish");
    assert.equal(init.method, "POST");
    assert.equal(url, api + "stage/deploys/" + id + "/restore");
    if (options.timeout) throw new Error("Timeout");
    published = options.live ?? id;
    return Response.json({ site_id: "stage", id: options.restored ?? id });
  }
  async function verify(draftId) {
    const draft = draftId !== undefined;
    events.push(draft ? "verify draft" : "verify live");
    await verifyPublishedBuild(html, assets, async (url, init) => {
      assert.equal(init.headers, undefined);
      assert.equal(init.redirect, "error");
      const target = new URL(url);
      assert.equal(target.origin, draft ? origin : "https://" + host);
      if (draft && options.blocked) return new Response(null, { status: 403 });
      if (target.pathname === "/") return new Response(html + hud);
      return new Response((draft ? options.draftBytes : options.liveBytes) ?? assets.get(entry));
    }, draftId);
    if (options.concurrent) published = "another";
  }
  return { events, result: deployStaging({ env, run, request, verify }) };
}

test("checks the immutable draft before publishing that ID and checking the primary URL", async () => {
  const { events, result } = simulate();
  await result;
  assert.deepEqual(events, [
    "site", "checksum", "draft", "checksum", "verify draft", "checksum", "site",
    "publish", "site", "checksum", "verify live",
  ]);
});

test("invalid targets, changed files, restricted drafts and failed checks prevent promotion", async () => {
  for (const [options, error] of [
    [{ site: "other" }, /Unexpected staging site/],
    [{ draft: { site_id: "other" } }, /draft identity/],
    [{ draft: { deploy_id: "../invalid" } }, /Invalid Netlify/],
    [{ draft: { deploy_url: "https://" + host } }, /draft identity/],
    [{ failCheck: 1 }, /Checksum/],
    [{ failCheck: 2 }, /Checksum/],
    [{ failCheck: 3 }, /Checksum/],
    [{ blocked: true }, /403/],
    [{ draftBytes: "changed" }, /bytes differ/],
    [{ local: "missing" }, /Missing staging/],
    [{ local: STAGING_API_BASE_URL + PRODUCTION_API_BASE_URL }, /Production API/],
    [{ concurrent: true }, /Staging changed/],
  ]) {
    const { events, result } = simulate(options);
    await assert.rejects(result, error);
    assert.ok(!events.includes("publish"));
  }
});

test("uncertain promotion or final failure never retries publication or rolls back", async () => {
  for (const [options, error] of [
    [{ timeout: true }, /Timeout/],
    [{ restored: "other" }, /confirm/],
    [{ live: "another" }, /confirm/],
    [{ liveBytes: "changed" }, /bytes differ/],
  ]) {
    const { events, result } = simulate(options);
    await assert.rejects(result, error);
    assert.equal(events.filter((event) => event === "publish").length, 1);
  }
});
