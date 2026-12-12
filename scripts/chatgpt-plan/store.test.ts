import assert from "node:assert/strict";
import { readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ChatGptPlanStore, defaultRoot, planUsageOf, type ProfileRecord } from "./store.ts";
import { tempDir } from "./__tests__/support.ts";

const temp = tempDir("store");
after(() => temp.remove());
let counter = 0;
const newStore = () => new ChatGptPlanStore(join(temp.path, `s${counter++}`));

const record = (overrides: Partial<ProfileRecord> = {}): ProfileRecord => ({
  client_id: "oaiapp_1",
  ext_agent_host_id: "urn:uuid:11111111-2222-4333-8444-555555555555",
  status: "active",
  subject: "sub",
  scopes: ["openid", "chatgpt.tokens.use.direct"],
  ...overrides,
});

describe("host ID", () => {
  it("is generated once, in the urn:uuid form, and reused", async () => {
    const store = newStore();
    const first = await store.hostId();
    assert.match(first, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(await store.hostId(), first);
    assert.equal(await new ChatGptPlanStore(store.root).hostId(), first, "across processes");
  });

  it("is distinct per installation", async () => {
    assert.notEqual(await newStore().hostId(), await newStore().hostId());
  });

  it("regenerates a malformed host file instead of sending it", async () => {
    const store = newStore();
    await store.hostId();
    await writeFile(join(store.root, "host.json"), '{"ext_agent_host_id":"alice@example.com"}');
    assert.match(await store.hostId(), /^urn:uuid:/);
  });
});

describe("profiles", () => {
  it("keeps each registration separate, even for the same email", async () => {
    const store = newStore();
    await store.saveProfile(record({ client_id: "oaiapp_a", email: "x@example.com", access_token: "ta" }));
    await store.saveProfile(record({ client_id: "oaiapp_b", email: "x@example.com", access_token: "tb" }));
    assert.equal((await store.loadProfile("oaiapp_a"))?.access_token, "ta");
    assert.equal((await store.loadProfile("oaiapp_b"))?.access_token, "tb");
    assert.equal((await store.listProfiles()).length, 2);
  });

  it("writes owner-only files and leaves no temp file behind", async () => {
    const store = newStore();
    await store.saveProfile(record());
    await store.setActive("oaiapp_1");
    await store.hostId();
    const dir = join(store.root, "profiles");
    for (const name of await readdir(dir)) assert.equal((await stat(join(dir, name))).mode & 0o077, 0, name);
    assert.equal((await stat(join(store.root, "active.json"))).mode & 0o077, 0);
    assert.equal((await stat(store.root)).mode & 0o077, 0);
    assert.deepEqual((await readdir(dir)).filter(name => name.endsWith(".tmp")), []);
  });

  it("derives paths from a hash so a client ID cannot shape one", async () => {
    const store = newStore();
    await store.saveProfile(record({ client_id: "../../escape" }));
    assert.equal((await store.loadProfile("../../escape"))?.client_id, "../../escape");
    assert.equal((await readdir(join(store.root, "profiles"))).length, 1);
    assert.match(await store.codexHome("../../escape"), /codex-home\/[0-9a-f]{32}$/);
  });

  it("answers nothing for an unknown client", async () => {
    assert.equal(await newStore().loadProfile("nope"), undefined);
  });
});

describe("planUsageOf", () => {
  it("separates identity-only from plan usage and from no connection", () => {
    assert.equal(planUsageOf(undefined), "not_connected");
    assert.equal(planUsageOf(record({ status: "pending", subject: undefined })), "not_connected");
    assert.equal(planUsageOf(record({ scopes: ["openid", "profile", "email"] })), "identity_only");
    assert.equal(planUsageOf(record()), "enabled");
  });
});

describe("withLock", () => {
  it("runs one holder at a time", async () => {
    const store = newStore();
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 4 }, () =>
        store.withLock("oaiapp_1", async () => {
          peak = Math.max(peak, ++active);
          await new Promise(resolve => setTimeout(resolve, 10));
          active--;
        }),
      ),
    );
    assert.equal(peak, 1);
  });

  it("releases the lock when the work throws", async () => {
    const store = newStore();
    await assert.rejects(store.withLock("oaiapp_1", async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await store.withLock("oaiapp_1", async () => "after"), "after");
  });

  it("takes over a lock left behind by a dead process", async () => {
    const store = newStore();
    await store.saveProfile(record());
    const lock = join(store.root, "profiles", (await readdir(join(store.root, "profiles"))).find(n => n.endsWith(".json"))!.replace(".json", ".lock"));
    await writeFile(lock, "");
    const old = new Date(Date.now() - 120_000);
    await utimes(lock, old, old);
    assert.equal(await store.withLock("oaiapp_1", async () => "ok", { staleMs: 30_000 }), "ok");
  });

  it("gives up waiting on a live lock", async () => {
    const store = newStore();
    await store.withLock("oaiapp_1", async () => {
      await assert.rejects(store.withLock("oaiapp_1", async () => {}, { waitMs: 60 }), /lock/);
    });
  });
});

describe("defaultRoot", () => {
  it("honors CHATGPT_PLAN_HOME and otherwise lives under the user's config directory", () => {
    assert.equal(defaultRoot("/x/y"), "/x/y");
    assert.match(defaultRoot(undefined), /\.config\/cloudflare-os\/chatgpt-plan$/);
  });
});
