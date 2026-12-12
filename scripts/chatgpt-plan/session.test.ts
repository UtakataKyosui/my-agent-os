import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { ChatGptPlanError } from "./errors.ts";
import { PlanSession, withBackoff } from "./session.ts";
import { ChatGptPlanStore, type ProfileRecord } from "./store.ts";
import { tempDir } from "./__tests__/support.ts";

const temp = tempDir("session");
after(() => temp.remove());
let counter = 0;

const T0 = Date.parse("2026-12-13T00:00:00Z");
const base = (overrides: Partial<ProfileRecord> = {}): ProfileRecord => ({
  client_id: "oaiapp_1",
  ext_agent_host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
  status: "active",
  subject: "sub",
  email: "a@example.com",
  id_token: "id-1",
  access_token: "access-1",
  refresh_token: "refresh-1",
  token_type: "Bearer",
  expires_in: 3600,
  scopes: ["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"],
  saved_at: new Date(T0).toISOString(),
  ...overrides,
});

async function setup(record: ProfileRecord, refresh: (form: Record<string, string>, n: number) => Response) {
  const store = new ChatGptPlanStore(`${temp.path}/s${counter++}`);
  await store.saveProfile(record);
  let clock = T0;
  const form: Record<string, string>[] = [];
  const sleeps: number[] = [];
  const session = new PlanSession(
    {
      store,
      now: () => clock,
      sleep: async ms => void sleeps.push(ms),
      fetchFn: (async (_url: string, init?: RequestInit) => {
        form.push(Object.fromEntries(init?.body as URLSearchParams));
        return refresh(form.at(-1)!, form.length);
      }) as unknown as typeof fetch,
    },
    record.client_id,
  );
  return { store, session, form, sleeps, advance: (ms: number) => void (clock += ms) };
}

const rotated = (n: number, extra: Record<string, unknown> = {}) =>
  Response.json({ access_token: `access-${n + 1}`, refresh_token: `refresh-${n + 1}`, token_type: "Bearer", expires_in: 3600, ...extra });

describe("PlanSession.accessToken", () => {
  it("returns the saved token without a request while it is fresh", async () => {
    const { session, form, advance } = await setup(base(), (_f, n) => rotated(n));
    advance(30 * 60_000);
    assert.equal(await session.accessToken(), "access-1");
    assert.equal(form.length, 0);
  });

  it("renews inside the skew window and replaces the whole token set together", async () => {
    const { session, store, form, advance } = await setup(base(), (_f, n) => rotated(n, { scope: "openid chatgpt.tokens.use.direct offline_access" }));
    advance(56 * 60_000);
    assert.equal(await session.accessToken(), "access-2");
    assert.deepEqual(form, [{ grant_type: "refresh_token", client_id: "oaiapp_1", refresh_token: "refresh-1", resource: "https://api.openai.com/v1" }]);
    const saved = await store.loadProfile("oaiapp_1");
    assert.equal(saved?.access_token, "access-2");
    assert.equal(saved?.refresh_token, "refresh-2");
    assert.equal(saved?.expires_in, 3600);
    assert.equal(saved?.saved_at, new Date(T0 + 56 * 60_000).toISOString());
    assert.deepEqual(saved?.scopes, ["openid", "chatgpt.tokens.use.direct", "offline_access"]);
    assert.equal(saved?.id_token, "id-1");
  });

  it("renews once for concurrent callers, even across sessions", async () => {
    const { session, store, form, advance } = await setup(base(), (_f, n) => rotated(n));
    advance(59 * 60_000);
    const other = new PlanSession((session as any).deps, "oaiapp_1");
    const tokens = await Promise.all([session.accessToken(), other.accessToken(), session.accessToken()]);
    assert.deepEqual(tokens, ["access-2", "access-2", "access-2"]);
    assert.equal(form.length, 1, "a rotating refresh token is never raced");
    assert.equal((await store.loadProfile("oaiapp_1"))?.refresh_token, "refresh-2");
  });

  it("renews a token the service refused, unless another process already replaced it", async () => {
    const { session, store, form } = await setup(base(), (_f, n) => rotated(n));
    assert.equal(await session.accessToken({ rejected: "access-1" }), "access-2");
    assert.equal(form.length, 1);
    // The refused token is no longer the saved one: no second renewal.
    assert.equal(await session.accessToken({ rejected: "access-1" }), "access-2");
    assert.equal(form.length, 1);
    assert.equal((await store.loadProfile("oaiapp_1"))?.access_token, "access-2");
  });

  it("clears unusable tokens on a revoked refresh token and keeps the registration", async () => {
    const { session, store, form, advance } = await setup(base(), () => Response.json({ error: "refresh_token_reused" }, { status: 400 }));
    advance(59 * 60_000);
    await assert.rejects(session.accessToken(), (e: any) => e.code === "reauth_required" && e.recovery === "sign_in_again");
    const saved = await store.loadProfile("oaiapp_1");
    assert.equal(saved?.status, "reauth_required");
    assert.equal(saved?.access_token, undefined);
    assert.equal(saved?.refresh_token, undefined);
    assert.equal(saved?.id_token, "id-1");
    assert.equal(saved?.client_id, "oaiapp_1");
    // The next attempt does not touch the network again.
    await assert.rejects(session.accessToken(), /can no longer be renewed/);
    assert.equal(form.length, 1);
  });

  it("reports a rejected client without discarding credentials", async () => {
    const { session, store, advance } = await setup(base(), () => Response.json({ error: "invalid_client" }, { status: 401 }));
    advance(59 * 60_000);
    await assert.rejects(session.accessToken(), (e: any) => e.code === "invalid_client" && e.recovery === "fix_configuration");
    assert.equal((await store.loadProfile("oaiapp_1"))?.refresh_token, "refresh-1");
    assert.equal((await store.loadProfile("oaiapp_1"))?.status, "active");
  });

  it("retries a temporary failure with bounded backoff and keeps credentials", async () => {
    const { session, store, form, sleeps, advance } = await setup(base(), () => new Response("", { status: 503 }));
    advance(59 * 60_000);
    await assert.rejects(session.accessToken(), (e: any) => e.recovery === "retry_later");
    assert.equal(form.length, 3);
    assert.deepEqual(sleeps, [500, 1000]);
    assert.equal((await store.loadProfile("oaiapp_1"))?.refresh_token, "refresh-1");
  });

  it("recovers when the temporary failure clears", async () => {
    const { session, advance } = await setup(base(), (_f, n) => (n < 2 ? new Response("", { status: 503 }) : rotated(n)));
    advance(59 * 60_000);
    assert.equal(await session.accessToken(), "access-3");
  });

  it("never refreshes an identity-only connection", async () => {
    const { session, form, advance } = await setup(base({ scopes: ["openid", "profile", "email"] }), (_f, n) => rotated(n));
    advance(59 * 60_000);
    await assert.rejects(session.accessToken(), (e: any) => e.code === "plan_usage_not_enabled" && e.recovery === "enable_plan_usage");
    assert.equal(form.length, 0);
  });

  it("stops using a connection whose renewed grant no longer includes plan usage", async () => {
    const { session, store, advance } = await setup(base(), (_f, n) => rotated(n, { scope: "openid profile email" }));
    advance(59 * 60_000);
    await assert.rejects(session.accessToken(), (e: any) => e.code === "plan_usage_not_enabled");
    assert.deepEqual((await store.loadProfile("oaiapp_1"))?.scopes, ["openid", "profile", "email"]);
    await assert.rejects(session.accessToken(), (e: any) => e.code === "plan_usage_not_enabled");
  });

  it("refuses a connection that is not signed in", async () => {
    for (const status of ["pending", "signed_out"] as const) {
      const { session } = await setup(base({ status }), (_f, n) => rotated(n));
      await assert.rejects(session.accessToken(), (e: any) => e.code === "not_signed_in");
    }
  });
});

describe("withBackoff", () => {
  it("retries only retry_later errors", async () => {
    let calls = 0;
    await assert.rejects(
      withBackoff({ sleep: async () => {} }, async () => {
        calls++;
        throw new ChatGptPlanError("x", "x", { recovery: "stop" });
      }),
    );
    assert.equal(calls, 1);
  });
});
