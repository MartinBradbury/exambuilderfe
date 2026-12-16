import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StaticRouter } from "react-router-dom";
import { createServer } from "vite";

// Transform the real JSX without listening on a port or loading .env or Axios.
let vite;
before(async () => {
  vite = await createServer({
    configFile: false,
    envDir: false,
    esbuild: { jsx: "automatic" },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: "offline-api",
      enforce: "pre",
      resolveId(id) {
        if (id === "../lib/api") return "\0offline-api";
      },
      load(id) {
        if (id === "\0offline-api") return "export const api = {};";
      },
    }],
  });
});
after(() => vite?.close());

const fieldsByPage = {
  Login: { email: "username", password: "current-password" },
  Register: { username: "username", email: "email", password1: "new-password", password2: "new-password" },
  ForgotPassword: { email: "email" },
  ResetPassword: { password1: "new-password", password2: "new-password" },
};

for (const [page, fields] of Object.entries(fieldsByPage)) {
  test(`${page} labels the credentials for password managers`, async () => {
    const { default: Page } = await vite.ssrLoadModule(`/src/pages/${page}.jsx`);
    const html = renderToStaticMarkup(createElement(
      StaticRouter, { location: "/?uid=sample&token=synthetic" }, createElement(Page),
    ));
    const inputs = html.match(/<input\b[^>]*>/g) ?? [];
    for (const [name, hint] of Object.entries(fields)) {
      const input = inputs.find((tag) => tag.includes(`name="${name}"`));
      assert.ok(input, name);
      assert.match(input, new RegExp(`autocomplete="${hint}"`, "i"));
      assert.ok(html.includes(`for="${input.match(/id="([^"]+)"/)[1]}"`));
      if (name.startsWith("password")) {
        assert.match(input, /type="password"/);
        assert.match(input, /required/);
        assert.doesNotMatch(input, /\svalue=/);
      }
    }
  });
}

test("a populated password is never serialised into markup", async () => {
  const { default: PasswordInput } = await vite.ssrLoadModule("/src/components/PasswordInput.jsx");
  const html = renderToStaticMarkup(createElement(PasswordInput, {
    autoComplete: "current-password",
    value: "synthetic-password",
    onChange: () => {},
  }));
  assert.doesNotMatch(html, /synthetic-password|\svalue=/);
});
