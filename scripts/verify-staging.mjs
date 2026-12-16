import { readFile, readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { STAGING_API_BASE_URL } from "../src/lib/apiEnv.js";
import { PRODUCTION_API_BASE_URL } from "../src/lib/productionApi.js";

const site = "https://exambuilder-staging.netlify.app";

function scripts(html) {
  return [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)].map((match) => match[1]);
}

export async function verifyPublishedBuild(html, assets, request = fetch) {
  async function download(path) {
    const response = await request(site + path, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error("Staging returned HTTP " + response.status);
    return response;
  }

  // A stale homepage may still be served while the new hashed asset is available.
  const expected = scripts(html);
  const published = scripts(await (await download("/")).text());
  if (!expected.some((path) => assets.has(path)) ||
      expected.length !== published.length ||
      expected.some((path, i) => path !== published[i])) {
    throw new Error("Published script references differ from the staging build.");
  }

  let foundStaging = false;
  for (const [path, local] of assets) {
    const remote = Buffer.from(await (await download(path)).arrayBuffer());
    if (!remote.equals(local)) throw new Error("Published bytes differ for " + path);
    if (remote.includes(PRODUCTION_API_BASE_URL)) throw new Error("Production API in published JS.");
    if (remote.includes(STAGING_API_BASE_URL)) foundStaging = true;
  }
  if (!foundStaging) throw new Error("Missing staging API in published JS.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const html = await readFile("dist/index.html", "utf8");
  const assets = new Map();
  for (const file of await readdir("dist/assets")) {
    if (file.endsWith(".js")) assets.set("/assets/" + file, await readFile("dist/assets/" + file));
  }

  // Allow a short window for the new deploy to reach the public CDN.
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await verifyPublishedBuild(html, assets);
      console.log("Verified staging API and published JS:", ...assets.keys());
      break;
    } catch (error) {
      if (attempt === 5) throw error;
      console.warn("Staging verification failed, retrying:", error.message);
      await delay(5000);
    }
  }
}
