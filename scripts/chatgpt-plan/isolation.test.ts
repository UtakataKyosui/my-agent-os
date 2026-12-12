// Guards for the "local only, no fallback, no credential reuse" boundaries of this module.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(here));

function walk(directory: string, accept: (path: string) => boolean, found: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    if (name === "node_modules" || name === "dist" || name === ".git" || name.startsWith(".wrangler")) continue;
    const path = join(directory, name);
    if (statSync(path).isDirectory()) walk(path, accept, found);
    else if (accept(path)) found.push(path);
  }
  return found;
}

const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const sources = walk(here, path => path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.includes("/__tests__/"));

describe("local-only", () => {
  it("is not referenced by any package, Worker config or release file", () => {
    const consumers = walk(join(root, "packages"), path => /\.(ts|tsx|js|json|jsonc|mjs)$/.test(path))
      .concat(walk(join(root, "scripts", "release"), path => path.endsWith(".ts")))
      .filter(path => /chatgpt-plan|chatgpt_plan/.test(readFileSync(path, "utf8")));
    assert.deepEqual(consumers.map(path => relative(root, path)), []);
  });

  it("has no network listener other than the 127.0.0.1 sign-in callback", () => {
    const listeners = sources.filter(path => /\.listen\(/.test(readFileSync(path, "utf8")));
    assert.deepEqual(listeners.map(path => relative(here, path)), ["oauth.ts"]);
    assert.match(readFileSync(join(here, "oauth.ts"), "utf8"), /host: "127\.0\.0\.1"/);
    assert.doesNotMatch(readFileSync(join(here, "oauth.ts"), "utf8"), /0\.0\.0\.0|"::"|localhost:/);
  });
});

describe("no fallback billing path and no credential reuse", () => {
  const code = sources.map(path => [relative(here, path), readFileSync(path, "utf8")] as const);
  it("never reads an API key from the environment", () => {
    for (const [name, text] of code) {
      assert.doesNotMatch(strip(text), /(OPENAI|CODEX)_API_KEY|OPENAI_BASE_URL|OPENAI_ORG/, name);
    }
  });

  it("never reads Codex's own credential file or the default Codex home", () => {
    for (const [name, text] of code) {
      assert.doesNotMatch(strip(text), /readFile[^\n]*auth\.json|\.codex["'`/]|homedir\(\)[^\n]*codex/i, name);
    }
  });

  it("only talks to OpenAI over the documented endpoints", () => {
    const urls = new Set<string>();
    for (const [, text] of code) for (const match of strip(text).matchAll(/https?:\/\/[^\s"'`)]+/g)) urls.add(match[0]);
    for (const url of urls) {
      if (url.includes("\\")) continue; // The loopback redirect's regular expression, not an endpoint.
      assert.match(url, /^(https:\/\/(auth|api)\.openai\.com|http:\/\/127\.0\.0\.1)/, url);
    }
  });
});
