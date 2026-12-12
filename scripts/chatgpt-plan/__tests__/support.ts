// Test doubles for the ChatGPT plan flow: an OpenAI authorization server and models endpoint behind
// an injected `fetch`, a "browser" that completes (or declines) the authorization request against
// the real loopback listener, and helpers around the fake app-server. Fixtures live under the OS
// temp directory, never in the workspace (see scripts/vite.config.ts).

import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CodexCommand } from "../app-server.ts";
import { ISSUER, PLAN_USAGE_SCOPE } from "../constants.ts";
import type { CliIo } from "../cli.ts";
import { ChatGptPlanStore } from "../store.ts";

export const FAKE_APP_SERVER = join(dirname(fileURLToPath(import.meta.url)), "fake-app-server.ts");

export function tempDir(prefix: string): { path: string; remove(): void } {
  const path = mkdtempSync(join(tmpdir(), `chatgpt-plan-${prefix}-`));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export interface SigningKey {
  alg: "RS256" | "ES256";
  kid: string;
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

export function makeSigningKey(alg: "RS256" | "ES256" = "RS256", kid = "key-1"): SigningKey {
  const pair =
    alg === "RS256"
      ? generateKeyPairSync("rsa", { modulusLength: 2048 })
      : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid, alg, use: "sig" };
  return { alg, kid, privateKey: pair.privateKey, jwk };
}

export function signJwt(key: SigningKey, claims: Record<string, unknown>): string {
  const head = b64({ alg: key.alg, kid: key.kid, typ: "JWT" });
  const body = b64(claims);
  const signature = sign("sha256", Buffer.from(`${head}.${body}`), {
    key: key.privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${head}.${body}.${signature.toString("base64url")}`;
}

export interface FormCall {
  url: string;
  method: string;
  form: Record<string, string>;
  authorization: string | undefined;
}

export type BrowserMode = "approve" | "deny" | "bad-state" | "no-client-id" | "other-client-id";

interface Authorization {
  url: URL;
  redirectUri: string;
  state: string;
  nonce: string;
  challenge: string;
}

/** An in-memory OpenAI: discovery, JWKS, token, revocation and models, plus the user's browser. */
export class FakeOpenAi {
  readonly key = makeSigningKey();
  readonly calls: FormCall[] = [];
  readonly authorizations: Authorization[] = [];
  clientId = "oaiapp_test";
  subject = "sub_alice";
  email = "alice@example.com";
  /** Scopes the user grants in the browser. */
  grantedScopes = ["openid", "profile", "email", "offline_access", "resource.invoke", PLAN_USAGE_SCOPE];
  browser: BrowserMode = "approve";
  expiresIn = 3600;
  /** Answers a refresh_token grant. Default: a rotated token set with the same scopes. */
  onRefresh: (form: Record<string, string>) => Response = form => this.tokenResponse(form);
  revokeStatus = 200;
  onModels: (authorization: string | undefined) => Response = () =>
    Response.json({
      models: [
        { slug: "hidden-model", display_name: "Hidden", visibility: "hide" },
        { slug: "gpt-test", display_name: "GPT Test", visibility: "list" },
      ],
    });
  private counter = 0;
  private lastCode = "";
  private lastAuthorization: Authorization | undefined;

  readonly fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const form =
      init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : ({} as Record<string, string>);
    this.calls.push({ url: url.toString(), method, form, authorization: headers.get("authorization") ?? undefined });

    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: ISSUER,
        jwks_uri: `${ISSUER}/.well-known/jwks.json`,
        revocation_endpoint: `${ISSUER}/api/accounts/oauth/revoke`,
      });
    }
    if (url.pathname === "/.well-known/jwks.json") return Response.json({ keys: [this.key.jwk] });
    if (url.pathname === "/api/accounts/oauth/token") {
      if (form.grant_type === "refresh_token") return this.onRefresh(form);
      return this.exchange(form);
    }
    if (url.pathname === "/api/accounts/oauth/revoke") return new Response("", { status: this.revokeStatus });
    if (url.pathname === "/v1/models") return this.onModels(headers.get("authorization") ?? undefined);
    return new Response("not found", { status: 404 });
  };

  /** Everything the server has been sent, as one string, for leak assertions. */
  get transcript(): string {
    return JSON.stringify(this.calls);
  }

  tokenResponse(form: Record<string, string>, extra: Record<string, unknown> = {}): Response {
    this.counter++;
    return Response.json({
      access_token: `access-${this.counter}`,
      refresh_token: `refresh-${this.counter}`,
      token_type: "Bearer",
      expires_in: this.expiresIn,
      scope: this.grantedScopes.join(" "),
      ...(form.grant_type === "authorization_code"
        ? { id_token: this.idToken(form.client_id ?? this.clientId) }
        : {}),
      ...extra,
    });
  }

  idToken(audience: string, overrides: Record<string, unknown> = {}): string {
    const nonce = this.lastAuthorization?.nonce;
    return signJwt(this.key, {
      iss: ISSUER,
      aud: audience,
      sub: this.subject,
      email: this.email,
      nonce,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      ...overrides,
    });
  }

  private exchange(form: Record<string, string>): Response {
    const authorization = this.lastAuthorization;
    const verifierMatches =
      authorization !== undefined &&
      createHash("sha256").update(form.code_verifier ?? "").digest("base64url") === authorization.challenge;
    if (
      form.code !== this.lastCode ||
      !verifierMatches ||
      form.redirect_uri !== authorization?.redirectUri ||
      form.resource !== "https://api.openai.com/v1"
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    return this.tokenResponse(form);
  }

  /** The user's browser: records the authorization request and follows it to the loopback callback. */
  readonly openUrl = async (target: string): Promise<void> => {
    const url = new URL(target);
    const authorization: Authorization = {
      url,
      redirectUri: url.searchParams.get("redirect_uri") ?? "",
      state: url.searchParams.get("state") ?? "",
      nonce: url.searchParams.get("nonce") ?? "",
      challenge: url.searchParams.get("code_challenge") ?? "",
    };
    this.authorizations.push(authorization);
    this.lastAuthorization = authorization;
    this.lastCode = `code-${this.authorizations.length}`;

    const callback = new URL(authorization.redirectUri);
    const reauth = url.searchParams.get("client_id") !== "dynamic_agent_client";
    if (this.browser === "deny") {
      callback.searchParams.set("error", "access_denied");
      callback.searchParams.set("state", authorization.state);
    } else {
      callback.searchParams.set("code", this.lastCode);
      callback.searchParams.set("state", this.browser === "bad-state" ? "forged" : authorization.state);
      if (this.browser === "other-client-id") callback.searchParams.set("client_id", "oaiapp_other");
      else if (this.browser !== "no-client-id" && !reauth) callback.searchParams.set("client_id", this.clientId);
    }
    // The browser follows the redirect after this call returns, as it would for real.
    setTimeout(() => void fetch(callback).catch(() => {}), 10);
  };

  /** What the browser was sent for the Nth authorization request, as query parameters. */
  authorize(index = this.authorizations.length - 1): URLSearchParams {
    return this.authorizations[index]!.url.searchParams;
  }

  refreshCalls(): FormCall[] {
    return this.calls.filter(call => call.form.grant_type === "refresh_token");
  }
}

export interface Harness {
  io: CliIo;
  fake: FakeOpenAi;
  store: ChatGptPlanStore;
  out: string[];
  err: string[];
  /** Everything the CLI printed, joined. */
  output(): string;
  recordPath: string;
  dir: string;
  setCodexArgs(args: string[]): void;
  records(): Record<string, any>[];
  cleanup(): void;
}

/** A CLI wired to the fakes, with its own storage root, clock and app-server stand-in. */
export function makeHarness(options: { codexArgs?: string[] } = {}): Harness {
  const temp = tempDir("cli");
  const fake = new FakeOpenAi();
  const store = new ChatGptPlanStore(join(temp.path, "state"));
  const out: string[] = [];
  const err: string[] = [];
  const recordPath = join(temp.path, "app-server.jsonl");
  let codexArgs = options.codexArgs ?? [];
  const codex = (): CodexCommand => ({
    command: process.execPath,
    args: [FAKE_APP_SERVER, `--record=${recordPath}`, ...codexArgs],
  });
  const io: CliIo = {
    out: text => out.push(text),
    err: line => err.push(line),
    env: {},
    store,
    fetchFn: fake.fetchFn,
    now: () => Date.now(),
    sleep: async () => {},
    openUrl: fake.openUrl,
    get codex() {
      return codex();
    },
    cwd: temp.path,
    callbackPort: 0,
    callbackTimeoutMs: 5_000,
  };
  return {
    io,
    fake,
    store,
    out,
    err,
    output: () => [...out, ...err].join("\n"),
    recordPath,
    dir: temp.path,
    setCodexArgs: args => {
      codexArgs = args;
    },
    records: () => {
      try {
        return readFileSync(recordPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(line => JSON.parse(line));
      } catch {
        return [];
      }
    },
    cleanup: temp.remove,
  };
}
