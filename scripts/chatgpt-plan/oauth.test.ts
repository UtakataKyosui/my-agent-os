import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request } from "node:http";
import { describe, it } from "node:test";
import {
  assertLoopbackRedirect,
  buildAuthorizeUrl,
  createPkce,
  exchangeCode,
  interpretCallback,
  redactAuthorizeUrl,
  refreshTokens,
  revokeRefreshToken,
  startCallbackListener,
  withoutHints,
  type AuthorizeRequest,
} from "./oauth.ts";

const BASE: Omit<AuthorizeRequest, "registration"> = {
  hostId: "urn:uuid:11111111-2222-4333-8444-555555555555",
  redirectUri: "http://127.0.0.1:1455/auth/callback",
  state: "state-1",
  nonce: "nonce-1",
  codeChallenge: "challenge-1",
};

describe("buildAuthorizeUrl", () => {
  it("registers dynamically with the app name for a new account", () => {
    const query = buildAuthorizeUrl({ ...BASE, registration: { kind: "new" } }).searchParams;
    assert.equal(query.get("client_id"), "dynamic_agent_client");
    assert.equal(query.get("agent_name_hint"), "cloudflare-os");
    assert.equal(query.get("ext_agent_host_id"), BASE.hostId);
    assert.equal(query.get("response_type"), "code");
    assert.equal(query.get("state"), "state-1");
    assert.equal(query.get("nonce"), "nonce-1");
    assert.equal(query.get("code_challenge_method"), "S256");
    assert.equal(query.get("resource"), "https://api.openai.com/v1");
    assert.equal(
      query.get("scope"),
      "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
    );
  });

  it("reuses the issued client for a returning account and omits the name hint", () => {
    const url = buildAuthorizeUrl({
      ...BASE,
      registration: { kind: "existing", clientId: "oaiapp_1", idTokenHint: "jwt", loginHint: "a@b.c" },
      prompt: "consent",
    });
    const query = url.searchParams;
    assert.equal(query.get("client_id"), "oaiapp_1");
    assert.equal(query.has("agent_name_hint"), false);
    assert.equal(query.get("id_token_hint"), "jwt");
    assert.equal(query.get("login_hint"), "a@b.c");
    assert.equal(query.get("prompt"), "consent");
    assert.equal(query.has("force_reconsent"), false);
  });

  it("redacts and strips account hints", () => {
    const url = buildAuthorizeUrl({
      ...BASE,
      registration: { kind: "existing", clientId: "oaiapp_1", idTokenHint: "jwt-secret", loginHint: "a@b.c" },
    });
    assert.equal(redactAuthorizeUrl(url).includes("jwt-secret"), false);
    assert.equal(redactAuthorizeUrl(url).includes("a%40b.c"), false);
    assert.equal(withoutHints(url).toString().includes("jwt-secret"), false);
    assert.equal(url.searchParams.get("id_token_hint"), "jwt-secret", "the original is untouched");
  });

  it("accepts only an IPv4 loopback callback", () => {
    assertLoopbackRedirect("http://127.0.0.1:54321/auth/callback");
    for (const bad of [
      "http://localhost:1455/auth/callback",
      "http://127.0.0.1:1455/callback",
      "https://127.0.0.1:1455/auth/callback",
      "http://example.com:1455/auth/callback",
      "http://127.0.0.1.evil.test:1455/auth/callback",
    ]) {
      assert.throws(() => assertLoopbackRedirect(bad), /redirect_not_loopback|127\.0\.0\.1/, bad);
      assert.throws(() => buildAuthorizeUrl({ ...BASE, redirectUri: bad, registration: { kind: "new" } }));
    }
  });
});

describe("createPkce", () => {
  it("derives the S256 challenge without padding", () => {
    const { verifier, challenge } = createPkce();
    assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
    assert.equal(challenge.includes("="), false);
    assert.notEqual(createPkce().verifier, verifier);
  });
});

describe("interpretCallback", () => {
  const expectedNew = { state: "s" };
  it("returns the code and the issued client ID of a new registration", () => {
    assert.deepEqual(interpretCallback({ code: "c", state: "s", client_id: "oaiapp_1" }, expectedNew), {
      type: "code",
      code: "c",
      clientId: "oaiapp_1",
    });
  });

  it("checks the state before anything else, even on an error", () => {
    assert.throws(() => interpretCallback({ error: "access_denied", state: "x" }, expectedNew), /does not belong/);
    assert.throws(() => interpretCallback({ code: "c" }, expectedNew), /does not belong/);
  });

  it("reports a decline without a code", () => {
    assert.deepEqual(interpretCallback({ error: "access_denied", state: "s" }, expectedNew), {
      type: "denied",
    });
  });

  it("rejects other authorization errors and a missing code", () => {
    assert.throws(() => interpretCallback({ error: "server_error", state: "s" }, expectedNew), /server_error/);
    assert.throws(() => interpretCallback({ state: "s", client_id: "oaiapp_1" }, expectedNew), /no authorization code/);
  });

  it("treats a registration without an issued client ID as incomplete", () => {
    for (const client_id of [undefined, "dynamic_agent_client"]) {
      assert.throws(
        () => interpretCallback({ code: "c", state: "s", ...(client_id ? { client_id } : {}) }, expectedNew),
        /incomplete/,
      );
    }
  });

  it("keeps the saved client for a reauthorization and rejects a different one", () => {
    const expected = { state: "s", clientId: "oaiapp_1" };
    assert.deepEqual(interpretCallback({ code: "c", state: "s" }, expected), {
      type: "code",
      code: "c",
      clientId: "oaiapp_1",
    });
    assert.throws(() => interpretCallback({ code: "c", state: "s", client_id: "oaiapp_2" }, expected), /different client/);
  });
});

function get(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host } }, response => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("startCallbackListener", () => {
  it("binds the loopback address and resolves with the first callback", async () => {
    const listener = await startCallbackListener({ port: 0 });
    try {
      const port = Number(new URL(listener.redirectUri).port);
      assert.match(listener.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
      assert.equal(await get(port, "/elsewhere", `127.0.0.1:${port}`), 404);
      assert.equal(await get(port, "/auth/callback?code=c&state=s", `evil.test:${port}`), 400, "rebinding");
      assert.equal(await get(port, "/auth/callback?code=c&state=s", `127.0.0.1:${port}`), 200);
      assert.deepEqual(await listener.result, { code: "c", state: "s" });
    } finally {
      await listener.close();
    }
  });

  it("falls back to a free port when the preferred one is taken", async () => {
    const first = await startCallbackListener({ port: 0 });
    try {
      const busy = Number(new URL(first.redirectUri).port);
      const second = await startCallbackListener({ port: busy });
      try {
        assert.notEqual(new URL(second.redirectUri).port, String(busy));
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
    }
  });

  it("gives up after the timeout", async () => {
    const listener = await startCallbackListener({ port: 0, timeoutMs: 20 });
    try {
      await assert.rejects(listener.result, /No sign-in callback/);
    } finally {
      await listener.close();
    }
  });
});

function tokenFetch(status: number, body: unknown, captured: { form?: Record<string, string>; url?: string } = {}) {
  return (async (url: string, init?: RequestInit) => {
    captured.url = url;
    captured.form = Object.fromEntries(init?.body as URLSearchParams);
    return new Response(JSON.stringify(body), { status, headers: { "x-request-id": "req_1" } });
  }) as unknown as typeof fetch;
}

describe("token endpoint", () => {
  const ok = { access_token: "a", refresh_token: "r", id_token: "i", token_type: "Bearer", expires_in: 3600, scope: "openid chatgpt.tokens.use.direct" };

  it("exchanges the code with the issued client, the verifier and the same redirect and resource", async () => {
    const captured: { form?: Record<string, string>; url?: string } = {};
    const tokens = await exchangeCode({
      fetchFn: tokenFetch(200, ok, captured),
      clientId: "oaiapp_1",
      code: "c",
      verifier: "v",
      redirectUri: "http://127.0.0.1:1455/auth/callback",
    });
    assert.equal(captured.url, "https://auth.openai.com/api/accounts/oauth/token");
    assert.deepEqual(captured.form, {
      grant_type: "authorization_code",
      client_id: "oaiapp_1",
      code: "c",
      code_verifier: "v",
      redirect_uri: "http://127.0.0.1:1455/auth/callback",
      resource: "https://api.openai.com/v1",
    });
    assert.deepEqual(tokens.scopes, ["openid", "chatgpt.tokens.use.direct"]);
  });

  it("refreshes without a scope so the grant is kept", async () => {
    const captured: { form?: Record<string, string> } = {};
    await refreshTokens({ fetchFn: tokenFetch(200, ok, captured), clientId: "oaiapp_1", refreshToken: "r" });
    assert.deepEqual(captured.form, {
      grant_type: "refresh_token",
      client_id: "oaiapp_1",
      refresh_token: "r",
      resource: "https://api.openai.com/v1",
    });
  });

  it("maps each documented unusable-token code to sign-in-again, keeping status and request ID", async () => {
    for (const code of [
      "invalid_grant",
      "invalid_refresh_token",
      "token_expired",
      "refresh_token_expired",
      "refresh_token_invalidated",
      "refresh_token_reused",
    ]) {
      await assert.rejects(
        refreshTokens({ fetchFn: tokenFetch(400, { error: code }), clientId: "c", refreshToken: "r" }),
        (error: any) => error.code === code && error.recovery === "sign_in_again" && error.status === 400 && error.requestId === "req_1",
      );
    }
  });

  it("separates a bad client, a temporary failure and an unknown rejection", async () => {
    await assert.rejects(
      refreshTokens({ fetchFn: tokenFetch(401, { error: "invalid_client" }), clientId: "c", refreshToken: "r" }),
      (error: any) => error.recovery === "fix_configuration",
    );
    await assert.rejects(
      refreshTokens({ fetchFn: tokenFetch(503, {}), clientId: "c", refreshToken: "r" }),
      (error: any) => error.recovery === "retry_later",
    );
    await assert.rejects(
      refreshTokens({ fetchFn: tokenFetch(400, { error: "invalid_request" }), clientId: "c", refreshToken: "r" }),
      (error: any) => error.recovery === "stop",
    );
    await assert.rejects(
      refreshTokens({ fetchFn: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch, clientId: "c", refreshToken: "r" }),
      (error: any) => error.code === "network_error" && error.recovery === "retry_later",
    );
  });

  it("does not echo the response body into the error", async () => {
    await assert.rejects(
      refreshTokens({
        fetchFn: tokenFetch(400, { error: "invalid_grant", error_description: "secret-detail", refresh_token: "leaky" }),
        clientId: "c",
        refreshToken: "r",
      }),
      (error: any) => !JSON.stringify([error.message, error.code]).match(/secret-detail|leaky/),
    );
  });

  it("revokes with the refresh token and refuses an endpoint off the issuer", async () => {
    const captured: { form?: Record<string, string>; url?: string } = {};
    await revokeRefreshToken({
      fetchFn: (async (url: string, init?: RequestInit) => {
        captured.url = url;
        captured.form = Object.fromEntries(init?.body as URLSearchParams);
        return new Response("", { status: 200 });
      }) as unknown as typeof fetch,
      clientId: "oaiapp_1",
      refreshToken: "r",
      revocationEndpoint: "https://auth.openai.com/api/accounts/oauth/revoke",
    });
    assert.deepEqual(captured.form, { token: "r", token_type_hint: "refresh_token", client_id: "oaiapp_1" });
    await assert.rejects(
      revokeRefreshToken({
        fetchFn: tokenFetch(200, {}),
        clientId: "c",
        refreshToken: "r",
        revocationEndpoint: "https://evil.example/revoke",
      }),
      /not on the issuer/,
    );
  });
});
