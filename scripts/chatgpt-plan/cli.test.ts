import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { main } from "./cli.ts";
import { PLAN_USAGE_SCOPE } from "./constants.ts";
import { planUsageOf } from "./store.ts";
import { makeHarness, type Harness } from "./__tests__/support.ts";

let harness: Harness | undefined;
afterEach(() => {
  harness?.cleanup();
  harness = undefined;
});

function setup(options: Parameters<typeof makeHarness>[0] = {}): Harness {
  harness = makeHarness(options);
  return harness;
}

const IDENTITY_ONLY = ["openid", "profile", "email"];

describe("signin", () => {
  it("registers a new client, validates the identity and saves a plan-enabled connection", async () => {
    const h = setup();
    assert.equal(await main(["signin"], h.io), 0);

    const request = h.fake.authorize(0);
    assert.equal(request.get("client_id"), "dynamic_agent_client");
    assert.equal(request.get("agent_name_hint"), "cloudflare-os");
    assert.equal(request.get("ext_agent_host_id"), await h.store.hostId());
    assert.match(request.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
    assert.equal(
      request.get("scope"),
      `openid profile email offline_access resource.invoke ${PLAN_USAGE_SCOPE}`,
    );
    assert.equal(request.get("resource"), "https://api.openai.com/v1");
    assert.equal(request.get("code_challenge_method"), "S256");

    const profile = await h.store.loadProfile("oaiapp_test");
    assert.equal(profile?.status, "active");
    assert.equal(profile?.subject, "sub_alice");
    assert.equal(planUsageOf(profile), "enabled");
    assert.equal(await h.store.activeClientId(), "oaiapp_test");
    assert.match(h.output(), /ChatGPT plan usage: granted/);
  });

  it("keeps identity and plan usage apart: an identity-only grant cannot run anything", async () => {
    const h = setup();
    h.fake.grantedScopes = IDENTITY_ONLY;
    assert.equal(await main(["signin"], h.io), 0);

    assert.equal(planUsageOf(await h.store.loadProfile("oaiapp_test")), "identity_only");
    assert.match(h.output(), /NOT granted \(identity only\)/);

    const code = await main(["run", "hello"], h.io);
    assert.equal(code, 4);
    assert.match(h.err.at(-1) ?? "", /plan_usage_not_enabled/);
    assert.match(h.err.at(-1) ?? "", /enable-plan/);
    // No app-server was started and no refresh or model request reached the network.
    assert.deepEqual(h.records(), []);
    assert.equal(h.fake.refreshCalls().length, 0);
    assert.equal(h.fake.calls.filter(call => call.url.includes("/v1/models")).length, 0);
  });

  it("stops without exchanging a code when the user declines", async () => {
    const h = setup();
    h.fake.browser = "deny";
    assert.equal(await main(["signin"], h.io), 1);
    assert.match(h.err.join("\n"), /declined/);
    assert.equal(h.fake.calls.filter(call => call.url.includes("/oauth/token")).length, 0);
    assert.deepEqual(await h.store.listProfiles(), []);
  });

  it("rejects a callback with a forged state", async () => {
    const h = setup();
    h.fake.browser = "bad-state";
    assert.equal(await main(["signin"], h.io), 4);
    assert.match(h.err.join("\n"), /state_mismatch/);
    assert.equal(h.fake.calls.filter(call => call.url.includes("/oauth/token")).length, 0);
  });

  it("treats a new registration without an issued client ID as incomplete", async () => {
    const h = setup();
    h.fake.browser = "no-client-id";
    assert.equal(await main(["signin"], h.io), 4);
    assert.match(h.err.join("\n"), /registration_incomplete/);
    assert.deepEqual(await h.store.listProfiles(), []);
  });

  it("keeps the issued client ID when the code exchange fails, and reuses it next time", async () => {
    const h = setup();
    const original = h.fake.fetchFn;
    let failExchange = true;
    h.io.fetchFn = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (failExchange && url.endsWith("/oauth/token")) {
        h.fake.calls.push({ url, method: "POST", form: {}, authorization: undefined });
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return original(input, init);
    };
    assert.equal(await main(["signin"], h.io), 4);
    const pending = await h.store.loadProfile("oaiapp_test");
    assert.equal(pending?.status, "pending");

    failExchange = false;
    assert.equal(await main(["signin"], h.io), 0);
    // The second attempt reauthorized the saved registration instead of registering again.
    assert.equal(h.fake.authorize().get("client_id"), "oaiapp_test");
    assert.equal(h.fake.authorize().has("agent_name_hint"), false);
    assert.equal((await h.store.listProfiles()).length, 1);
  });

  it("enable-plan reauthorizes the same client with consent after an earlier decline", async () => {
    const h = setup();
    h.fake.grantedScopes = IDENTITY_ONLY;
    await main(["signin"], h.io);
    h.fake.grantedScopes = [...IDENTITY_ONLY, "offline_access", "resource.invoke", PLAN_USAGE_SCOPE];
    assert.equal(await main(["enable-plan"], h.io), 0);

    const request = h.fake.authorize();
    assert.equal(request.get("client_id"), "oaiapp_test");
    assert.equal(request.get("prompt"), "consent");
    assert.equal(request.has("agent_name_hint"), false);
    assert.ok(request.get("id_token_hint"), "the retained ID token identifies the account");
    assert.equal(request.get("login_hint"), "alice@example.com");
    assert.equal(request.get("ext_agent_host_id"), await h.store.hostId());
    assert.equal(request.get("scope")?.includes(PLAN_USAGE_SCOPE), true);
    assert.equal(planUsageOf(await h.store.loadProfile("oaiapp_test")), "enabled");
    assert.equal((await h.store.listProfiles()).length, 1);
  });

  it("never prints an authorization URL that carries an account hint", async () => {
    const h = setup();
    await main(["signin"], h.io);
    await main(["enable-plan"], h.io);
    const idToken = (await h.store.loadProfile("oaiapp_test"))?.id_token as string;
    assert.ok(h.fake.authorize().get("id_token_hint"));
    assert.equal(h.output().includes(idToken), false);
    assert.match(h.output(), /id_token_hint=REDACTED/);
  });

  it("refuses an account other than the one saved for the connection", async () => {
    const h = setup();
    await main(["signin"], h.io);
    const before = await h.store.loadProfile("oaiapp_test");
    h.fake.subject = "sub_mallory";
    assert.equal(await main(["signin", "--profile", "oaiapp_test"], h.io), 1);
    assert.match(h.err.join("\n"), /identity_mismatch/);
    assert.deepEqual(await h.store.loadProfile("oaiapp_test"), before);
  });

  it("rejects an ID token whose nonce is not the one of this attempt", async () => {
    const h = setup();
    const original = h.fake.tokenResponse.bind(h.fake);
    h.fake.tokenResponse = (form, extra) =>
      original(form, { ...extra, id_token: h.fake.idToken("oaiapp_test", { nonce: "someone-elses" }) });
    assert.equal(await main(["signin"], h.io), 4);
    assert.match(h.err.join("\n"), /invalid_id_token/);
    assert.equal((await h.store.loadProfile("oaiapp_test"))?.status, "pending");
  });

  it("prints a hand-openable URL without hints for --no-open", async () => {
    const h = setup();
    await main(["signin"], h.io);
    h.io.openUrl = async () => assert.fail("must not open a browser");
    // Nobody completes the flow, so give up quickly.
    h.io.callbackTimeoutMs = 50;
    await main(["enable-plan", "--no-open"], h.io);
    const printed = h.err.find(line => line.startsWith("Open this URL")) ?? "";
    assert.match(printed, /client_id=oaiapp_test/);
    assert.equal(printed.includes("id_token_hint"), false);
    assert.equal(printed.includes("login_hint"), false);
  });
});

describe("status", () => {
  it("reports identity and permission state, never a token", async () => {
    const h = setup();
    await main(["signin"], h.io);
    h.out.length = 0;
    assert.equal(await main(["status", "--json"], h.io), 0);
    const [entry] = JSON.parse(h.out.join(""));
    assert.deepEqual(
      { client_id: entry.client_id, plan_usage: entry.plan_usage, active: entry.active },
      { client_id: "oaiapp_test", plan_usage: "enabled", active: true },
    );
    const profile = await h.store.loadProfile("oaiapp_test");
    for (const secret of [profile?.access_token, profile?.refresh_token, profile?.id_token]) {
      assert.equal(h.out.join("").includes(secret as string), false);
    }
  });
});

describe("run", () => {
  it("completes a turn through app-server with the plan token and no API key", async () => {
    const h = setup();
    await main(["signin"], h.io);
    const previous = { openai: process.env.OPENAI_API_KEY, codex: process.env.CODEX_API_KEY };
    h.out.length = 0;
    process.env.OPENAI_API_KEY = "sk-leak-canary";
    process.env.CODEX_API_KEY = "codex-leak-canary";
    try {
      assert.equal(await main(["run", "say", "hi"], h.io), 0);
    } finally {
      for (const [name, value] of [
        ["OPENAI_API_KEY", previous.openai],
        ["CODEX_API_KEY", previous.codex],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    assert.equal(h.out.join("").trim(), "Token sharing works.");

    const records = h.records();
    const start = records.find(entry => entry.kind === "start")!;
    assert.equal(start.accessToken, (await h.store.loadProfile("oaiapp_test"))?.access_token);
    assert.equal(start.envKeys.includes("OPENAI_API_KEY"), false);
    assert.equal(start.envKeys.includes("CODEX_API_KEY"), false);
    assert.equal(start.codexHome, await h.store.codexHome("oaiapp_test"));
    assert.equal(JSON.stringify(start).includes("canary"), false);

    const methods = records.filter(entry => entry.kind === "message").map(entry => entry.message.method);
    assert.deepEqual(methods, ["initialize", "initialized", "thread/start", "turn/start"]);
    const initialize = records.find(entry => entry.message?.method === "initialize")!.message;
    assert.equal(initialize.params.clientInfo.name, h.fake.authorize(0).get("agent_name_hint"));
    const turn = records.find(entry => entry.message?.method === "turn/start")!.message;
    assert.deepEqual(turn.params.input, [{ type: "text", text: "say hi", text_elements: [] }]);
    // The model came from the account's own catalog, with the same token.
    assert.equal(records.find(entry => entry.message?.method === "thread/start")!.message.params.model, "gpt-test");
  });

  it("verify passes only on a completed turn with the expected reply", async () => {
    const h = setup();
    await main(["signin"], h.io);
    assert.equal(await main(["verify"], h.io), 0);
    assert.match(h.out.join(""), /PASS/);
  });

  it("stops at a usage limit, points to ChatGPT Settings and uses no other billing path", async () => {
    const h = setup({ codexArgs: ["--mode=usage-limit"] });
    await main(["signin"], h.io);
    assert.equal(await main(["run", "hello"], h.io), 3);
    const message = h.err.at(-1) ?? "";
    assert.match(message, /subscription_sharing_usage_limit_exceeded/);
    assert.match(message, /ChatGPT Settings → Usage/);
    assert.match(message, /No other billing path was used/);
    // One attempt only: no retry loop, no second app-server.
    assert.equal(h.records().filter(entry => entry.kind === "start").length, 1);
  });

  it("renews a refused token once, restarts app-server and resumes the same thread", async () => {
    const h = setup();
    await main(["signin"], h.io);
    const first = (await h.store.loadProfile("oaiapp_test"))?.access_token as string;
    h.setCodexArgs([`--reject=${first}`]);
    assert.equal(await main(["run", "hello"], h.io), 0);

    assert.equal(h.fake.refreshCalls().length, 1);
    assert.equal("scope" in h.fake.refreshCalls()[0]!.form, false, "a refresh keeps the grant");
    assert.equal(h.fake.refreshCalls()[0]!.form.client_id, "oaiapp_test");
    const starts = h.records().filter(entry => entry.kind === "start");
    assert.equal(starts.length, 2);
    assert.equal(starts[0]!.accessToken, first);
    assert.notEqual(starts[1]!.accessToken, first);
    const messages = h.records().filter(entry => entry.kind === "message").map(entry => entry.message);
    const resume = messages.find(message => message.method === "thread/resume");
    assert.equal(resume?.params.threadId, "thr_1");
    // The renewed token set was saved together.
    const saved = await h.store.loadProfile("oaiapp_test");
    assert.equal(saved?.access_token, starts[1]!.accessToken);
    assert.equal(saved?.refresh_token, "refresh-2");
  });

  it("does not loop when the renewed token is refused too", async () => {
    const h = setup({ codexArgs: ["--mode=unauthorized"] });
    await main(["signin"], h.io);
    assert.equal(await main(["run", "hello"], h.io), 4);
    assert.equal(h.fake.refreshCalls().length, 1, "renewed once");
    assert.equal(h.records().filter(entry => entry.kind === "start").length, 2, "retried once");
    assert.match(h.err.at(-1) ?? "", /unauthorized/);
  });

  it("asks the user to sign in again when the refresh token is revoked, without falling back", async () => {
    const h = setup();
    h.fake.expiresIn = 60; // Already inside the renewal window, so the next use renews.
    await main(["signin"], h.io);
    h.fake.onRefresh = () => Response.json({ error: "refresh_token_invalidated" }, { status: 401 });
    assert.equal(await main(["run", "hello"], h.io), 4);
    assert.match(h.err.at(-1) ?? "", /reauth_required/);
    assert.deepEqual(h.records(), [], "no inference was attempted");
    const profile = await h.store.loadProfile("oaiapp_test");
    assert.equal(profile?.status, "reauth_required");
    assert.equal(profile?.access_token, undefined);
    assert.equal(profile?.refresh_token, undefined);
    assert.ok(profile?.id_token, "the ID token stays as the next sign-in's hint");
    assert.equal(profile?.client_id, "oaiapp_test");
  });

  it("requires a prompt", async () => {
    const h = setup();
    await main(["signin"], h.io);
    assert.equal(await main(["run"], h.io), 2);
  });

  it("explains how to sign in when there is no connection", async () => {
    const h = setup();
    assert.equal(await main(["run", "hello"], h.io), 4);
    assert.match(h.err.at(-1) ?? "", /signin/);
  });
});

describe("signout", () => {
  it("revokes the refresh token, clears the tokens and keeps the registration", async () => {
    const h = setup();
    await main(["signin"], h.io);
    const refreshToken = (await h.store.loadProfile("oaiapp_test"))?.refresh_token;
    assert.equal(await main(["signout"], h.io), 0);

    const revoke = h.fake.calls.find(call => call.url.endsWith("/oauth/revoke"));
    assert.deepEqual(revoke?.form, {
      token: refreshToken,
      token_type_hint: "refresh_token",
      client_id: "oaiapp_test",
    });
    const profile = await h.store.loadProfile("oaiapp_test");
    assert.equal(profile?.status, "signed_out");
    assert.equal(profile?.access_token, undefined);
    assert.equal(profile?.refresh_token, undefined);
    assert.equal(profile?.id_token, undefined);
    assert.equal(profile?.client_id, "oaiapp_test");
    assert.equal(profile?.ext_agent_host_id, await h.store.hostId());
    assert.equal(await main(["run", "hello"], h.io), 4);
  });

  it("clears locally and says so when revocation cannot be confirmed", async () => {
    const h = setup();
    await main(["signin"], h.io);
    h.fake.revokeStatus = 503;
    assert.equal(await main(["signout"], h.io), 0);
    assert.match(h.err.join("\n"), /revocation was not confirmed/);
    assert.equal((await h.store.loadProfile("oaiapp_test"))?.refresh_token, undefined);
    assert.equal(h.fake.calls.filter(call => call.url.endsWith("/oauth/revoke")).length, 3, "bounded backoff");
  });
});

describe("models and credentials", () => {
  it("lists the visible models with the saved token", async () => {
    const h = setup();
    await main(["signin"], h.io);
    h.out.length = 0;
    assert.equal(await main(["models"], h.io), 0);
    assert.equal(h.out.join(""), "gpt-test\tGPT Test\n");
  });

  it("writes credential files readable only by the owner", async () => {
    const h = setup();
    await main(["signin"], h.io);
    for (const file of [
      join(h.store.root, "host.json"),
      join(h.store.root, "active.json"),
      ...(await h.store.listProfiles()).map(() => ""),
    ].filter(Boolean)) {
      assert.equal((await stat(file)).mode & 0o077, 0, file);
    }
    const profiles = join(h.store.root, "profiles");
    const { readdir } = await import("node:fs/promises");
    for (const name of await readdir(profiles)) {
      assert.equal((await stat(join(profiles, name))).mode & 0o077, 0, name);
    }
  });

  it("never prints a token, a code or an ID token", async () => {
    const h = setup();
    await main(["signin"], h.io);
    await main(["run", "hello"], h.io);
    await main(["status"], h.io);
    await main(["models"], h.io);
    await main(["signout"], h.io);
    const text = h.output();
    for (const secret of [/access-\d/, /refresh-\d/, /code-\d/, /eyJ[A-Za-z0-9_-]{10,}/]) {
      assert.doesNotMatch(text, secret);
    }
  });
});

describe("usage", () => {
  it("rejects an unknown command", async () => {
    const h = setup();
    assert.equal(await main(["frobnicate"], h.io), 2);
  });
});
