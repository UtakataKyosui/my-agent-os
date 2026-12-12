import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { assertNoCodexAuthFile, buildChildEnv, runTurn } from "./app-server.ts";
import { APP_SERVER_ARGS } from "./constants.ts";
import { FAKE_APP_SERVER, tempDir } from "./__tests__/support.ts";
import { readFileSync } from "node:fs";

const temp = tempDir("app-server");
after(() => temp.remove());
let counter = 0;
const freshHome = () => join(temp.path, `home${counter++}`);

function fakeCodex(...extra: string[]) {
  const record = join(temp.path, `r${counter++}.jsonl`);
  return {
    record,
    codex: { command: process.execPath, args: [FAKE_APP_SERVER, `--record=${record}`, ...extra] },
    lines: () => readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line)),
  };
}

describe("launch configuration", () => {
  it("passes exactly the documented Responses-provider flags", () => {
    assert.deepEqual(APP_SERVER_ARGS, [
      "app-server",
      "--listen",
      "stdio://",
      "-c",
      'model_provider="openai_chatgpt_plan"',
      "-c",
      'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
      "-c",
      'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
      "-c",
      'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
      "-c",
      'model_providers.openai_chatgpt_plan.wire_api="responses"',
      "-c",
      "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
      "-c",
      "model_providers.openai_chatgpt_plan.supports_websockets=false",
    ]);
  });

  it("gives the child the access token and an isolated home, and no API key or other credential", () => {
    const env = buildChildEnv({
      accessToken: "tok",
      codexHome: "/state/codex-home/abc",
      parent: {
        PATH: "/usr/bin",
        HOME: "/home/u",
        OPENAI_API_KEY: "sk-1",
        CODEX_API_KEY: "sk-2",
        OPENAI_BASE_URL: "https://elsewhere.example",
        OPENAI_ORG_ID: "org",
        CODEX_HOME: "/home/u/.codex",
        ACCESS_TOKEN: "stale",
        GITHUB_TOKEN: "ghp",
        HTTPS_PROXY: "http://proxy:3128",
      },
    });
    assert.deepEqual(env, {
      PATH: "/usr/bin",
      HOME: "/home/u",
      HTTPS_PROXY: "http://proxy:3128",
      CODEX_HOME: "/state/codex-home/abc",
      ACCESS_TOKEN: "tok",
    });
  });

  it("refuses an isolated home that holds Codex's own auth file", async () => {
    const home = join(temp.path, "home-with-auth");
    await mkdir(home, { recursive: true });
    await assertNoCodexAuthFile(home);
    await writeFile(join(home, "auth.json"), "{}");
    await assert.rejects(assertNoCodexAuthFile(home), /auth\.json/);
    await assert.rejects(
      runTurn({ codex: fakeCodex().codex, accessToken: "t", codexHome: home, prompt: "p", cwd: temp.path }),
      (error: any) => error.code === "codex_auth_file_present",
    );
  });
});

describe("runTurn", () => {
  it("initializes, starts a thread and a turn, and succeeds only on a completed turn", async () => {
    const fake = fakeCodex();
    const deltas: string[] = [];
    const result = await runTurn({
      codex: fake.codex,
      accessToken: "tok",
      codexHome: freshHome(),
      prompt: "hi",
      model: "gpt-test",
      cwd: temp.path,
      onDelta: delta => deltas.push(delta),
    });
    assert.deepEqual({ status: result.status, text: result.text, threadId: result.threadId }, { status: "completed", text: "Token sharing works.", threadId: "thr_1" });
    assert.deepEqual(deltas, ["Token sharing ", "works."]);

    const messages = fake.lines().filter(line => line.kind === "message").map(line => line.message);
    assert.deepEqual(messages.map(message => message.method), ["initialize", "initialized", "thread/start", "turn/start"]);
    assert.deepEqual(messages[0].params.clientInfo, { name: "cloudflare-os", title: "Cloudflare OS", version: "1.0.0" });
    assert.equal(messages[2].params.model, "gpt-test");
    assert.equal(messages[2].params.approvalPolicy, "never");
    assert.equal(messages[2].params.sandbox, "read-only");
    assert.equal("id" in messages[1], false, "initialized is a notification");
    const start = fake.lines()[0];
    assert.deepEqual(start.argv.slice(start.argv.indexOf("app-server")), [...APP_SERVER_ARGS]);
  });

  it("resumes a saved thread", async () => {
    const fake = fakeCodex();
    const result = await runTurn({ codex: fake.codex, accessToken: "tok", codexHome: freshHome(), prompt: "again", cwd: temp.path, threadId: "thr_9" });
    assert.equal(result.threadId, "thr_9");
    const methods = fake.lines().filter(line => line.kind === "message").map(line => line.message.method);
    assert.deepEqual(methods, ["initialize", "initialized", "thread/resume", "turn/start"]);
  });

  it("does not treat a failed turn as success", async () => {
    const fake = fakeCodex("--mode=usage-limit");
    const result = await runTurn({ codex: fake.codex, accessToken: "tok", codexHome: freshHome(), prompt: "hi", cwd: temp.path });
    assert.equal(result.status, "failed");
    assert.equal(result.failure?.recovery, "manage_usage");
    assert.equal(result.text, "");
  });

  it("answers a server-initiated request with a refusal", async () => {
    const fake = fakeCodex("--mode=server-request");
    await runTurn({ codex: fake.codex, accessToken: "tok", codexHome: freshHome(), prompt: "hi", cwd: temp.path });
    const reply = fake.lines().map(line => line.message).find(message => message?.id === "srv_1");
    assert.equal(reply.error.code, -32601);
  });

  it("times out a turn that never completes and stops the child", async () => {
    const fake = fakeCodex("--mode=hang");
    await assert.rejects(
      runTurn({ codex: fake.codex, accessToken: "tok", codexHome: freshHome(), prompt: "hi", cwd: temp.path, timeoutMs: 100 }),
      (error: any) => error.code === "turn_timeout",
    );
  });

  it("reports a missing Codex binary", async () => {
    await assert.rejects(
      runTurn({ codex: { command: join(temp.path, "no-such-codex"), args: [] }, accessToken: "t", codexHome: freshHome(), prompt: "p", cwd: temp.path }),
      (error: any) => error.code === "codex_not_found" && error.recovery === "fix_configuration",
    );
  });
});
