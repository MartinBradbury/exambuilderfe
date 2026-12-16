import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { draftOrigin, stagingHost, verifyDist } from "./verify-staging.mjs";

export async function deployStaging({ env, run, request, verify }) {
  const { NETLIFY_SITE_ID: siteId, NETLIFY_AUTH_TOKEN: token, RUNNER_TEMP: temp } = env;
  if (!siteId || !token || !temp) throw new Error("Missing staging deployment configuration.");

  // Credentials are only sent to the Netlify API, never to preview or public HTML.
  async function api(path, method = "GET") {
    const response = await request("https://api.netlify.com/api/v1/sites/" + path, {
      method,
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error("Netlify " + method + " returned HTTP " + response.status);
    return response.json();
  }

  async function publishedId() {
    const site = await api(stagingHost);
    if (site.id !== siteId || !site.published_deploy?.id || site.published_deploy.locked) {
      throw new Error("Unexpected staging site, missing published deployment or site locked.");
    }
    return site.published_deploy.id;
  }

  function checkFiles() {
    run("sha256sum", ["--check", temp + "/staging.sha256"], { stdio: "inherit" });
  }

  const previous = await publishedId();
  console.log("Previous staging deployment:", previous);
  checkFiles();
  const draft = JSON.parse(run(temp + "/netlify/node_modules/.bin/netlify", [
    "deploy", "--draft", "--no-build", "--json", "--dir=dist", "--site=" + siteId,
    "--message=Staging deployment from " + env.GITHUB_REF_NAME,
  ], { encoding: "utf8" }));
  const id = draft.deploy_id;
  if (draft.site_id !== siteId || id === previous || draft.deploy_url !== draftOrigin(id)) {
    throw new Error("Unexpected Netlify draft identity or URL.");
  }

  console.log("Verifying staging draft:", id);
  checkFiles();
  await verify(id);
  checkFiles();
  if (await publishedId() !== previous) throw new Error("Staging changed during draft verification.");

  // One publish request only. A timeout may mean publication already succeeded.
  console.log("Publishing verified staging deployment:", id);
  const restored = await api(encodeURIComponent(siteId) + "/deploys/" + id + "/restore", "POST");
  if (restored.id !== id || restored.site_id !== siteId || await publishedId() !== id) {
    throw new Error("Could not confirm the verified deployment is live. Inspect staging manually.");
  }
  checkFiles();
  await verify();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await deployStaging({ env: process.env, run: execFileSync, request: fetch, verify: verifyDist });
}
