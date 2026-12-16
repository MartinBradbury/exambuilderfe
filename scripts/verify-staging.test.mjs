import assert from "node:assert/strict";
import { test } from "node:test";
import { STAGING_API_BASE_URL } from "../src/lib/apiEnv.js";
import { PRODUCTION_API_BASE_URL } from "../src/lib/productionApi.js";
import { verifyPublishedBuild } from "./verify-staging.mjs";

const entry = "/assets/index-sample.js";
const html = '<script type="module" src="' + entry + '"></script>';
const assets = new Map([
  [entry, Buffer.from(STAGING_API_BASE_URL)],
  ["/assets/chunk.js", Buffer.from("sample")],
]);

function serve(files, page = html) {
  return async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "https://exambuilder-staging.netlify.app");
    assert.equal(options.redirect, "error");
    if (pathname === "/") return new Response(page);
    if (!files.has(pathname)) return new Response(null, { status: 404 });
    return new Response(files.get(pathname));
  };
}

test("accepts the matching staging entry point and JS chunks", async () => {
  await verifyPublishedBuild(html, assets, serve(assets));
});

const hud = '<script async src="/.netlify/scripts/hud?variant=public" data-nf-variant="public"></script>';

test("accepts Netlify's trailing public HUD and still checks application bytes", async () => {
  await verifyPublishedBuild(html, assets, serve(assets, html + hud));
  const changed = new Map(assets).set(entry, Buffer.from("changed"));
  await assert.rejects(verifyPublishedBuild(html, assets, serve(changed, html + hud)), /bytes differ/);
});

test("only permits one exact trailing HUD alongside the expected scripts", async () => {
  for (const page of [
    html + hud + hud,
    hud + html,
    html + hud.replace("variant=public", "variant=other"),
    html + hud.replace("/.netlify/", "https://example.invalid/.netlify/"),
    html + '<script src="/assets/unexpected.js"></script>' + hud,
    html.replace("index-sample", "index-old") + hud,
    hud,
  ]) {
    await assert.rejects(verifyPublishedBuild(html, assets, serve(assets, page)), /references/);
  }
});

test("rejects a stale homepage even if the expected asset is available", async () => {
  const stale = html.replace("index-sample", "index-old");
  await assert.rejects(verifyPublishedBuild(html, assets, serve(assets, stale)), /references/);
});

test("rejects missing or overwritten assets, including the SPA fallback", async () => {
  for (const path of assets.keys()) {
    const changed = new Map(assets);
    changed.delete(path);
    await assert.rejects(verifyPublishedBuild(html, assets, serve(changed)), /404/);
    changed.set(path, html);
    await assert.rejects(verifyPublishedBuild(html, assets, serve(changed)), /bytes differ/);
  }
});

test("rejects identical bundles with a missing staging URL or a production URL", async () => {
  const missing = new Map([[entry, Buffer.from("sample")]]);
  const mixed = new Map(assets).set("/assets/chunk.js", Buffer.from(PRODUCTION_API_BASE_URL));
  await assert.rejects(verifyPublishedBuild(html, missing, serve(missing)), /Missing staging API/);
  await assert.rejects(verifyPublishedBuild(html, mixed, serve(mixed)), /Production API/);
});
