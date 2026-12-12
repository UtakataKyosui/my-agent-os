// These tests run the launcher against a fake `claude` that only records how it was called.
// Nothing here reaches a real Claude Code, a real account, or a credential file: the fake is the
// only `claude` on the PATH the launcher sees, and every test passes `claudeBinary` explicitly.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { fileAuditLog } from "./audit-log.ts";
import { detectBillingVariables, resolveClaudeBinary } from "./environment.ts";
import {
  CONFIRM_PHRASE,
  EXIT_CANCELLED,
  EXIT_CLAUDE_UNAVAILABLE,
  EXIT_REFUSED,
  exitCodeFor,
  runHandoff,
  type HandoffEnvironment,
  type HandoffRequest,
} from "./handoff.ts";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE_SOURCE = join(here, "testdata", "fake-claude.cjs");
const CLI = join(here, "cli.ts");
const SENTINEL = "sk-ant-SENTINEL-do-not-leak-0123456789";

interface Call {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
}

let sandbox: string;
let fakeClaude: string;
let recordFile: string;
let workDir: string;

beforeEach(() => {
  // Outside the workspace: `scripts/` tests must not write into the tree they fingerprint.
  sandbox = mkdtempSync(join(tmpdir(), "claude-handoff-test-"));
  mkdirSync(join(sandbox, "bin"));
  fakeClaude = join(sandbox, "bin", "claude");
  copyFileSync(FAKE_SOURCE, fakeClaude);
  chmodSync(fakeClaude, 0o755);
  recordFile = join(sandbox, "calls.jsonl");
  workDir = join(sandbox, "work");
  mkdirSync(workDir);
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

const sensitive = (names: string[]) => names.filter(name => /^(ANTHROPIC_|CLAUDE_|AWS_)/.test(name)).toSorted();

function neverLaunched(status: number, expected: number): void {
  assert.equal(status, expected);
  assert.deepEqual(calls(), []);
}

/** The only directories the launcher can see: the fake, and the directory of `node` for its shebang. */
function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: [join(sandbox, "bin"), dirname(process.execPath)].join(delimiter),
    HOME: sandbox,
    FAKE_CLAUDE_RECORD: recordFile,
    ...extra,
  };
}

function calls(): Call[] {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function sink() {
  const chunks: string[] = [];
  return { write: (text: string) => chunks.push(text), text: () => chunks.join("") };
}

interface Harness {
  io: HandoffEnvironment;
  stdout: ReturnType<typeof sink>;
  stderr: ReturnType<typeof sink>;
  prompts: string[];
}

function harness(overrides: Partial<HandoffEnvironment> & { answer?: boolean } = {}): Harness {
  const stdout = sink();
  const stderr = sink();
  const prompts: string[] = [];
  const { answer = true, ...rest } = overrides;
  const io: HandoffEnvironment = {
    env: isolatedEnv(),
    stdout,
    stderr,
    interactive: true,
    confirm: async prompt => {
      prompts.push(prompt);
      return answer;
    },
    log: { record() {} },
    ...rest,
  };
  return { io, stdout, stderr, prompts };
}

function request(text: string, extra: Partial<HandoffRequest> = {}): HandoffRequest {
  return { text, cwd: workDir, claudeBinary: fakeClaude, ...extra };
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise(done => setTimeout(done, 20));
  }
}

describe("a confirmed handoff", () => {
  it("runs claude once with the request as its only argument, in the chosen directory", async () => {
    const { io, stdout, stderr, prompts } = harness();
    const status = await runHandoff(request("Summarise the open TODOs.\n"), io);

    assert.equal(status, 0);
    assert.equal(stderr.text(), "");
    assert.deepEqual(prompts, [`Type "${CONFIRM_PHRASE}" to start Claude Code with this request: `]);
    const [call, ...rest] = calls();
    assert.deepEqual(rest, []);
    assert.deepEqual(call.argv, ["Summarise the open TODOs."]);
    assert.equal(realpathSync(call.cwd), realpathSync(workDir));
    assert.match(stdout.text(), /Version\s+: 9\.9\.9 \(Claude Code, fake\)/);
    assert.match(stdout.text(), /Summarise the open TODOs\./);
    assert.match(stdout.text(), /sha256 [0-9a-f]{12}/);
  });

  it("adds no option: no print mode, no bare mode, no permission or account switches", async () => {
    const { io } = harness();
    await runHandoff(request("Hello there"), io);
    const [call] = calls();
    assert.equal(call.argv.length, 1);
    assert.ok(call.argv.every(argument => !argument.startsWith("-")));
  });

  it("hands over the environment unchanged and never mentions a credential value", async () => {
    const env = isolatedEnv({
      ANTHROPIC_API_KEY: SENTINEL,
      ANTHROPIC_BASE_URL: "https://gateway.invalid",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    const logFile = join(sandbox, "audit.jsonl");
    const { io, stdout, stderr } = harness({ env, log: fileAuditLog(logFile) });

    assert.equal(await runHandoff(request("Hello there"), io), 0);

    const [call] = calls();
    for (const [name, value] of Object.entries(env)) assert.equal(call.env[name], value, name);
    assert.deepEqual(sensitive(Object.keys(call.env)), sensitive(Object.keys(env)));

    assert.match(stdout.text(), /ANTHROPIC_API_KEY: an Anthropic API key/);
    assert.match(stdout.text(), /CLAUDE_CODE_USE_BEDROCK: Amazon Bedrock/);
    assert.match(stdout.text(), /ANTHROPIC_BASE_URL: a non-default API endpoint/);
    for (const surface of [stdout.text(), stderr.text(), readFileSync(logFile, "utf8")]) {
      assert.ok(!surface.includes(SENTINEL));
      assert.ok(!surface.includes("gateway.invalid"));
    }
  });
});

describe("a handoff that never starts claude", () => {
  it("is cancelled when the user does not confirm", async () => {
    const { io, stderr } = harness({ answer: false });
    neverLaunched(await runHandoff(request("Hello there"), io), EXIT_CANCELLED);
    assert.match(stderr.text(), /Cancelled/);
  });

  it("is refused when nobody is at a terminal, without even asking", async () => {
    const { io, prompts } = harness({ interactive: false });
    neverLaunched(await runHandoff(request("Hello there"), io), EXIT_REFUSED);
    assert.deepEqual(prompts, []);
  });

  it("is refused when the request contains a credential, and does not echo it", async () => {
    const { io, stdout, stderr, prompts } = harness();
    neverLaunched(await runHandoff(request(`use ${SENTINEL} please`), io), EXIT_REFUSED);
    assert.deepEqual(prompts, []);
    assert.ok(!stdout.text().includes(SENTINEL));
    assert.ok(!stderr.text().includes(SENTINEL));
    assert.match(stderr.text(), /credential/);
  });

  it("is refused when the request hides characters from the preview", async () => {
    const { io, prompts } = harness();
    neverLaunched(await runHandoff(request("hello \u001b[2J"), io), EXIT_REFUSED);
    assert.deepEqual(prompts, []);
  });

  it("is refused when the request would be read as a slash command", async () => {
    const { io } = harness();
    neverLaunched(await runHandoff(request("/login"), io), EXIT_REFUSED);
  });

  it("is refused when the working directory is missing", async () => {
    const { io } = harness();
    neverLaunched(await runHandoff(request("Hello", { cwd: join(sandbox, "missing") }), io), EXIT_REFUSED);
  });

  it("reports a missing claude binary and does not ask", async () => {
    const { io, stderr, prompts } = harness({ env: { PATH: dirname(process.execPath) } });
    const status = await runHandoff({ text: "Hello there", cwd: workDir }, io);
    neverLaunched(status, EXIT_CLAUDE_UNAVAILABLE);
    assert.deepEqual(prompts, []);
    assert.match(stderr.text(), /Install the official CLI/);
  });

  it("stops after the preview on a dry run", async () => {
    const { io, stdout, prompts } = harness({ interactive: false });
    neverLaunched(await runHandoff(request("Hello there", { dryRun: true }), io), 0);
    assert.deepEqual(prompts, []);
    assert.match(stdout.text(), /Dry run: nothing was launched/);
  });
});

describe("when claude fails", () => {
  it("passes its exit status through, runs it only once, and explains without switching anything", async () => {
    const env = isolatedEnv({ FAKE_CLAUDE_EXIT: "7", ANTHROPIC_API_KEY: SENTINEL });
    const { io, stderr } = harness({ env });

    assert.equal(await runHandoff(request("Hello there"), io), 7);

    assert.equal(calls().length, 1);
    assert.match(stderr.text(), /status 7\. Nothing was retried/);
    assert.match(stderr.text(), /sign in there/);
    assert.match(stderr.text(), /Usage limit reached/);
    assert.match(stderr.text(), /billed separately/);
    assert.ok(!stderr.text().includes(SENTINEL));
  });
});

describe("cancelling a running session", () => {
  it("stops claude with SIGTERM and reports 128+15 without starting it again", async () => {
    const controller = new AbortController();
    const { io } = harness({ env: isolatedEnv({ FAKE_CLAUDE_HOLD: "1" }), signal: controller.signal });
    const running = runHandoff(request("Hello there"), io);

    await waitFor(() => calls().length === 1, "claude to start");
    controller.abort();

    assert.equal(await running, 143);
    assert.equal(calls().length, 1);
  });

  it("escalates to SIGKILL when claude ignores SIGTERM", async () => {
    const controller = new AbortController();
    const { io } = harness({
      env: isolatedEnv({ FAKE_CLAUDE_HOLD: "1", FAKE_CLAUDE_IGNORE_TERM: "1" }),
      signal: controller.signal,
      killGraceMs: 100,
    });
    const running = runHandoff(request("Hello there"), io);

    await waitFor(() => calls().length === 1, "claude to start");
    controller.abort();

    assert.equal(await running, 137);
  });

  it("does not start claude when the abort arrives while waiting for the answer", async () => {
    const controller = new AbortController();
    const { io } = harness({
      signal: controller.signal,
      confirm: async () => {
        controller.abort();
        return true;
      },
    });
    assert.equal(await runHandoff(request("Hello there"), io), EXIT_CANCELLED);
    assert.deepEqual(calls(), []);
  });
});

describe("the audit log", () => {
  it("records events and measurements only, readable by its owner alone", async () => {
    const logFile = join(sandbox, "audit.jsonl");
    const text = "Please tidy the README";
    const env = isolatedEnv({ FAKE_CLAUDE_EXIT: "3", ANTHROPIC_AUTH_TOKEN: SENTINEL });
    const { io } = harness({ env, log: fileAuditLog(logFile) });

    await runHandoff(request(text), io);

    assert.equal(statSync(logFile).mode & 0o777, 0o600);
    const content = readFileSync(logFile, "utf8");
    const events = content.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.event), ["previewed", "launched", "exited"]);
    assert.deepEqual(events[0].billingVariables, ["ANTHROPIC_AUTH_TOKEN"]);
    assert.equal(events[2].exitCode, 3);
    assert.ok(!content.includes(SENTINEL));
    assert.ok(!content.includes(text));
  });

  it("records a refusal by reason without the text that caused it", async () => {
    const logFile = join(sandbox, "audit.jsonl");
    const { io } = harness({ log: fileAuditLog(logFile) });
    await runHandoff(request(`token ${SENTINEL}`), io);
    const content = readFileSync(logFile, "utf8");
    assert.match(content, /"event":"refused"/);
    assert.ok(!content.includes(SENTINEL));
  });
});

describe("exitCodeFor", () => {
  it("maps a signal to 128 plus its number", () => {
    assert.equal(exitCodeFor(5, null), 5);
    assert.equal(exitCodeFor(null, "SIGTERM"), 143);
    assert.equal(exitCodeFor(null, "SIGKILL"), 137);
  });
});

describe("billing environment", () => {
  it("names only the variables that redirect billing, and only when they are in effect", () => {
    const found = detectBillingVariables({
      ANTHROPIC_API_KEY: SENTINEL,
      CLAUDE_CODE_USE_VERTEX: "true",
      CLAUDE_CODE_USE_BEDROCK: "0",
      ANTHROPIC_AUTH_TOKEN: "",
      HOME: "/home/someone",
    });
    assert.deepEqual(found.map(variable => variable.name), ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_VERTEX"]);
    assert.ok(!JSON.stringify(found).includes(SENTINEL));
  });

  it("finds claude only on the PATH it is given", () => {
    assert.equal(resolveClaudeBinary({ PATH: join(sandbox, "bin") }), fakeClaude);
    assert.equal(resolveClaudeBinary({ PATH: relative(process.cwd(), dirname(fakeClaude)) }), fakeClaude);
    assert.equal(resolveClaudeBinary({}, relative(process.cwd(), fakeClaude)), fakeClaude);
    assert.equal(resolveClaudeBinary({ PATH: dirname(process.execPath) }), null);
    assert.equal(resolveClaudeBinary({}), null);
    writeFileSync(join(sandbox, "plain-file"), "");
    assert.equal(resolveClaudeBinary({}, join(sandbox, "plain-file")), null);
  });
});

// A child with a piped stdin is not a terminal, so these runs also show the launcher declines to
// start anything without a person present.
function run(args: string[], extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: isolatedEnv(extra),
    encoding: "utf8",
    input: "yes\n",
    cwd: workDir,
  });
}

describe("the command line", () => {
  it("refuses to start claude when stdin is not a terminal, even if 'yes' is piped in", () => {
    const result = run(["--message", "Hello there", "--claude-bin", fakeClaude]);
    assert.equal(result.status, EXIT_REFUSED);
    assert.match(result.stderr, /person must be at the terminal/);
    assert.deepEqual(calls(), []);
  });

  it("previews on --dry-run without a terminal and without launching", () => {
    const result = run(["--message", "Hello there", "--dry-run", "--claude-bin", fakeClaude]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Hello there/);
    assert.match(result.stdout, /Dry run/);
    assert.deepEqual(calls(), []);
  });

  it("needs exactly one source for the request", () => {
    assert.equal(run([]).status, EXIT_REFUSED);
    const both = run(["--message", "a", "--file", "b"]);
    assert.equal(both.status, EXIT_REFUSED);
    assert.match(both.stderr, /exactly one of --message or --file/);
  });

  it("reads a request file, and never a credential file", () => {
    const requestFile = join(sandbox, "request.md");
    writeFileSync(requestFile, "Check the build output\n");
    const ok = run(["--file", requestFile, "--dry-run", "--claude-bin", fakeClaude]);
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /Check the build output/);

    const credentialFile = join(sandbox, ".credentials.json");
    writeFileSync(credentialFile, "{}");
    const refused = run(["--file", credentialFile, "--dry-run", "--claude-bin", fakeClaude]);
    assert.equal(refused.status, EXIT_REFUSED);
    assert.match(refused.stderr, /credential file/);
  });

  it("prints usage for --help and for an unknown option", () => {
    const help = run(["--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: claude-code-handoff/);
    assert.equal(run(["--print"]).status, EXIT_REFUSED);
  });

  it("writes the audit log without request text or credentials", () => {
    const logFile = join(sandbox, "audit.jsonl");
    const result = run(
      ["--message", "Hello there", "--dry-run", "--claude-bin", fakeClaude, "--log-file", logFile],
      { ANTHROPIC_API_KEY: SENTINEL });
    assert.equal(result.status, 0);
    const content = readFileSync(logFile, "utf8");
    assert.ok(!content.includes(SENTINEL));
    assert.ok(!content.includes("Hello there"));
    assert.ok(!result.stdout.includes(SENTINEL));
    assert.ok(!result.stderr.includes(SENTINEL));
  });
});
