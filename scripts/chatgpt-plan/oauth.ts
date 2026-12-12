// The OAuth half of the ChatGPT plan flow: authorization request, loopback callback, code
// exchange, refresh and revocation. All network access goes through an injected `fetch`.

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  APP_NAME,
  AUTHORIZE_URL,
  CALLBACK_PATH,
  CALLBACK_PORT,
  DYNAMIC_CLIENT_ID,
  IDENTITY_SCOPES,
  ISSUER,
  PLAN_SCOPES,
  RESOURCE,
  TOKEN_URL,
} from "./constants.ts";
import { ChatGptPlanError } from "./errors.ts";

export type FetchFn = typeof fetch;

export function base64url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

/** A fresh random value for `state` or `nonce`. */
export function randomValue(): string {
  return base64url(randomBytes(32));
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

const LOOPBACK_REDIRECT = new RegExp(`^http://127\\.0\\.0\\.1:\\d{2,5}${CALLBACK_PATH}$`);

/** The redirect URI must be the IPv4 loopback callback; `localhost` and any other host are refused. */
export function assertLoopbackRedirect(redirectUri: string): void {
  if (!LOOPBACK_REDIRECT.test(redirectUri)) {
    throw new ChatGptPlanError(
      "redirect_not_loopback",
      `The callback must be http://127.0.0.1:<port>${CALLBACK_PATH}. ChatGPT plan usage here is for a locally running app only.`,
      { recovery: "fix_configuration" },
    );
  }
}

export type Registration =
  /** First sign-in for this ChatGPT account: dynamic registration. */
  | { kind: "new" }
  /** A saved connection: its issued client ID, and the hints retained from its last sign-in. */
  | { kind: "existing"; clientId: string; idTokenHint?: string; loginHint?: string };

export interface AuthorizeRequest {
  registration: Registration;
  hostId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  /** `consent` re-asks for permissions, e.g. when the user later opts in to plan usage. */
  prompt?: "consent";
}

export function buildAuthorizeUrl(request: AuthorizeRequest): URL {
  assertLoopbackRedirect(request.redirectUri);
  const url = new URL(AUTHORIZE_URL);
  const query = url.searchParams;
  const { registration } = request;
  if (registration.kind === "new") {
    query.set("client_id", DYNAMIC_CLIENT_ID);
    query.set("agent_name_hint", APP_NAME);
  } else {
    // A reauthorization omits `agent_name_hint`.
    query.set("client_id", registration.clientId);
    if (registration.idTokenHint !== undefined) {
      query.set("id_token_hint", registration.idTokenHint);
    }
    if (registration.loginHint !== undefined) query.set("login_hint", registration.loginHint);
  }
  query.set("ext_agent_host_id", request.hostId);
  query.set("response_type", "code");
  query.set("redirect_uri", request.redirectUri);
  query.set("scope", [...IDENTITY_SCOPES, ...PLAN_SCOPES].join(" "));
  query.set("resource", RESOURCE);
  query.set("state", request.state);
  query.set("nonce", request.nonce);
  query.set("code_challenge_method", "S256");
  query.set("code_challenge", request.codeChallenge);
  if (request.prompt !== undefined) query.set("prompt", request.prompt);
  return url;
}

/** The URL with every account hint masked, safe for logs and diagnostics. */
export function redactAuthorizeUrl(url: URL): string {
  const copy = new URL(url);
  for (const key of ["id_token_hint", "login_hint"]) {
    if (copy.searchParams.has(key)) copy.searchParams.set(key, "REDACTED");
  }
  return copy.toString();
}

/** The same request without the account hints, for a browser the user opens by hand. */
export function withoutHints(url: URL): URL {
  const copy = new URL(url);
  copy.searchParams.delete("id_token_hint");
  copy.searchParams.delete("login_hint");
  return copy;
}

// ---------------------------------------------------------------------------
// Loopback callback
// ---------------------------------------------------------------------------

export interface CallbackListener {
  redirectUri: string;
  /** The first well-formed callback's query parameters. */
  result: Promise<Record<string, string>>;
  close(): Promise<void>;
}

const DONE_PAGE =
  "<!doctype html><meta charset=utf-8><title>Cloudflare OS</title><p>You can close this tab and return to the terminal.</p>";

/**
 * Listens on 127.0.0.1 only. Starts on the preferred port and falls back to a free one, which the
 * authorization request then carries (only the port may vary between attempts).
 */
export async function startCallbackListener(
  options: { port?: number; timeoutMs?: number } = {},
): Promise<CallbackListener> {
  let settle!: { resolve(value: Record<string, string>): void; reject(error: Error): void };
  const result = new Promise<Record<string, string>>((resolve, reject) => {
    settle = { resolve, reject };
  });
  // The caller may close the listener without ever awaiting `result`.
  result.catch(() => {});

  let boundPort = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    // A request that names another host is a DNS-rebinding attempt, not the browser's redirect.
    if (request.headers.host !== `127.0.0.1:${boundPort}`) {
      response.writeHead(400).end();
      return;
    }
    if (request.method !== "GET" || url.pathname !== CALLBACK_PATH) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(DONE_PAGE);
    settle.resolve(Object.fromEntries(url.searchParams));
  });

  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port }, () => {
        server.off("error", reject);
        resolve();
      });
    });
  try {
    await listen(options.port ?? CALLBACK_PORT);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    await listen(0);
  }
  const address = server.address();
  boundPort = typeof address === "object" && address !== null ? address.port : 0;

  const timer = setTimeout(
    () =>
      settle.reject(
        new ChatGptPlanError("callback_timeout", "No sign-in callback arrived in time.", {
          recovery: "sign_in_again",
        }),
      ),
    options.timeoutMs ?? 5 * 60_000,
  );
  timer.unref();

  return {
    redirectUri: `http://127.0.0.1:${boundPort}${CALLBACK_PATH}`,
    result,
    close: () =>
      new Promise<void>(resolve => {
        clearTimeout(timer);
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export type CallbackOutcome =
  | { type: "code"; code: string; clientId: string }
  /** The user declined. No code exists and nothing may be exchanged. */
  | { type: "denied" };

/**
 * Validates the callback of one authorization attempt before anything is exchanged.
 * `expected.clientId` is the saved client ID of a reauthorization; without it this was a new
 * registration and the callback must carry the issued client ID.
 */
export function interpretCallback(
  params: Record<string, string>,
  expected: { state: string; clientId?: string },
): CallbackOutcome {
  if (params.state !== expected.state) {
    throw new ChatGptPlanError(
      "state_mismatch",
      "The callback does not belong to this sign-in attempt.",
      { recovery: "sign_in_again" },
    );
  }
  if (params.error === "access_denied") return { type: "denied" };
  if (params.error !== undefined) {
    throw new ChatGptPlanError("authorization_error", `Authorization failed (${params.error}).`, {
      recovery: "sign_in_again",
    });
  }
  if (params.code === undefined || params.code === "") {
    throw new ChatGptPlanError("missing_code", "The callback carried no authorization code.", {
      recovery: "sign_in_again",
    });
  }
  if (expected.clientId !== undefined) {
    if (params.client_id !== undefined && params.client_id !== expected.clientId) {
      throw new ChatGptPlanError(
        "client_id_mismatch",
        "The callback names a different client than the selected account's registration.",
        { recovery: "sign_in_again" },
      );
    }
    return { type: "code", code: params.code, clientId: expected.clientId };
  }
  if (params.client_id === undefined || params.client_id === DYNAMIC_CLIENT_ID) {
    throw new ChatGptPlanError(
      "registration_incomplete",
      "The callback did not carry an issued client ID, so registration is incomplete.",
      { recovery: "sign_in_again" },
    );
  }
  return { type: "code", code: params.code, clientId: params.client_id };
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

export interface TokenSet {
  accessToken: string;
  refreshToken: string | undefined;
  idToken: string | undefined;
  tokenType: string;
  expiresIn: number;
  /** Granted scopes; `undefined` when the response did not say. */
  scopes: string[] | undefined;
}

const UNUSABLE_REFRESH_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

async function postForm(
  fetchFn: FetchFn,
  url: string,
  form: Record<string, string>,
): Promise<{ status: number; body: unknown; requestId: string | undefined }> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form),
    });
  } catch (error) {
    throw new ChatGptPlanError(
      "network_error",
      "Could not reach the authorization server. Your sign-in is kept; try again later.",
      { recovery: "retry_later", cause: error },
    );
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  return {
    status: response.status,
    body,
    requestId: response.headers.get("x-request-id") ?? undefined,
  };
}

function tokenSetOf(body: unknown, status: number, requestId: string | undefined): TokenSet {
  const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof record.access_token !== "string" || typeof record.expires_in !== "number") {
    throw new ChatGptPlanError("invalid_token_response", "The token response was malformed.", {
      recovery: "stop",
      status,
      ...(requestId === undefined ? {} : { requestId }),
    });
  }
  return {
    accessToken: record.access_token,
    refreshToken: typeof record.refresh_token === "string" ? record.refresh_token : undefined,
    idToken: typeof record.id_token === "string" ? record.id_token : undefined,
    tokenType: typeof record.token_type === "string" ? record.token_type : "Bearer",
    expiresIn: record.expires_in,
    scopes: typeof record.scope === "string" ? record.scope.split(" ").filter(Boolean) : undefined,
  };
}

function tokenEndpointFailure(
  status: number,
  body: unknown,
  requestId: string | undefined,
): ChatGptPlanError {
  const code =
    typeof body === "object" && body !== null && typeof (body as { error?: unknown }).error === "string"
      ? (body as { error: string }).error
      : `http_${status}`;
  const base = { status, ...(requestId === undefined ? {} : { requestId }) };
  if (UNUSABLE_REFRESH_CODES.has(code)) {
    return new ChatGptPlanError(code, "The saved sign-in can no longer be renewed.", {
      recovery: "sign_in_again",
      ...base,
    });
  }
  if (code === "invalid_client") {
    return new ChatGptPlanError(code, "The saved client registration was rejected.", {
      recovery: "fix_configuration",
      ...base,
    });
  }
  if (status >= 500 || status === 429) {
    return new ChatGptPlanError(code, "The authorization server is temporarily unavailable.", {
      recovery: "retry_later",
      ...base,
    });
  }
  // Only the documented unusable-token codes discard credentials; anything else is reported as is.
  return new ChatGptPlanError(code, `The token request was rejected (${code}).`, {
    recovery: "stop",
    ...base,
  });
}

export async function exchangeCode(options: {
  fetchFn: FetchFn;
  clientId: string;
  code: string;
  verifier: string;
  redirectUri: string;
}): Promise<TokenSet> {
  const { status, body, requestId } = await postForm(options.fetchFn, TOKEN_URL, {
    grant_type: "authorization_code",
    client_id: options.clientId,
    code: options.code,
    code_verifier: options.verifier,
    redirect_uri: options.redirectUri,
    resource: RESOURCE,
  });
  if (status !== 200) throw tokenEndpointFailure(status, body, requestId);
  return tokenSetOf(body, status, requestId);
}

/** `scope` is omitted on purpose, so the refresh keeps the grant as it is. */
export async function refreshTokens(options: {
  fetchFn: FetchFn;
  clientId: string;
  refreshToken: string;
}): Promise<TokenSet> {
  const { status, body, requestId } = await postForm(options.fetchFn, TOKEN_URL, {
    grant_type: "refresh_token",
    client_id: options.clientId,
    refresh_token: options.refreshToken,
    resource: RESOURCE,
  });
  if (status !== 200) throw tokenEndpointFailure(status, body, requestId);
  return tokenSetOf(body, status, requestId);
}

/** An empty HTTP 200 is success, including for a token that was already invalid. */
export async function revokeRefreshToken(options: {
  fetchFn: FetchFn;
  clientId: string;
  refreshToken: string;
  revocationEndpoint: string;
}): Promise<void> {
  const endpoint = new URL(options.revocationEndpoint);
  if (endpoint.origin !== ISSUER) {
    throw new ChatGptPlanError(
      "revocation_endpoint_untrusted",
      "The revocation endpoint is not on the issuer; the refresh token was not sent.",
      { recovery: "stop" },
    );
  }
  const { status, requestId } = await postForm(options.fetchFn, endpoint.toString(), {
    token: options.refreshToken,
    token_type_hint: "refresh_token",
    client_id: options.clientId,
  });
  if (status !== 200) {
    throw new ChatGptPlanError(
      "revocation_failed",
      `Revocation was not confirmed (HTTP ${status}).`,
      {
        recovery: status >= 500 ? "retry_later" : "stop",
        status,
        ...(requestId === undefined ? {} : { requestId }),
      },
    );
  }
}
