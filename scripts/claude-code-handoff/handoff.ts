// Hand one user-confirmed request to the user's own, unmodified Claude Code.
//
// The launcher shows the request, waits for the user to type the confirmation word, and then runs
// `claude "<request>"` with the terminal inherited, so Claude Code's own sign-in, permission
// prompts and usage limits are what the user sees. It never reads, stores or forwards credentials,
// never changes the environment Claude Code starts with, never adds options to the command line,
// and never retries.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import type { AuditFields, AuditLog } from "./audit-log.ts";
import { detectBillingVariables, resolveClaudeBinary } from "./environment.ts";
import { checkRequest } from "./request.ts";

export const CONFIRM_PHRASE = "yes";

/** Exit codes of the launcher itself. Any other value is Claude Code's own exit status. */
export const EXIT_REFUSED = 2;
export const EXIT_CANCELLED = 3;
export const EXIT_CLAUDE_UNAVAILABLE = 4;
export const EXIT_LAUNCH_FAILED = 5;

const DEFAULT_KILL_GRACE_MS = 5000;
const VERSION_PROBE_TIMEOUT_MS = 10_000;

export interface TextSink {
  write(text: string): unknown;
}

export interface HandoffRequest {
  /** The raw request text. */
  text: string;
  /** Directory Claude Code starts in. */
  cwd: string;
  /** Show the preview and stop, without asking or launching. */
  dryRun?: boolean;
  /** Path of the `claude` binary; found on PATH when omitted. */
  claudeBinary?: string;
}

export interface HandoffEnvironment {
  /** The environment Claude Code is started with, passed through unchanged. */
  env: NodeJS.ProcessEnv;
  stdout: TextSink;
  stderr: TextSink;
  /** Whether a person is at a terminal who can read the preview and answer. */
  interactive: boolean;
  /** Resolves true only when the user typed the confirmation word. */
  confirm(prompt: string): Promise<boolean>;
  log: AuditLog;
  /** Aborting stops Claude Code (SIGTERM, then SIGKILL after `killGraceMs`). */
  signal?: AbortSignal;
  /** Called just before Claude Code takes over the terminal. */
  onLaunch?(): void;
  killGraceMs?: number;
}

/** The exit code to report for a child that ended with `code` or by `signal`. */
export function exitCodeFor(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return signal === null ? 1 : 128 + (osConstants.signals[signal] ?? 0);
}

// A version string is printed as part of the preview, so it must not be able to drive the terminal.
// eslint-disable-next-line no-control-regex
const NON_PRINTABLE = /[\u0000-\u001F\u007F-\u009F]/g;

function probeVersion(binary: string, env: NodeJS.ProcessEnv): string | null {
  const probe = spawnSync(binary, ["--version"], {
    env,
    encoding: "utf8",
    timeout: VERSION_PROBE_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (probe.error || probe.status !== 0) return null;
  const line = probe.stdout.split("\n")[0].replace(NON_PRINTABLE, "").trim().slice(0, 100);
  return line === "" ? null : line;
}

function displayPath(binary: string): string {
  try {
    const real = realpathSync(binary);
    return real === binary ? binary : `${binary} (-> ${real})`;
  } catch {
    return binary;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function describeBilling(env: NodeJS.ProcessEnv): string[] {
  const variables = detectBillingVariables(env);
  if (variables.length === 0) {
    return [
      "Billing: none of the environment variables that redirect Claude Code's billing are set.",
      "         Claude Code will ask you how to sign in if you are not signed in.",
    ];
  }
  return [
    "Billing: these variables are set in this shell (names only, values are never shown):",
    ...variables.map(variable => `           ${variable.name}: ${variable.meaning}`),
    "         This launcher changes none of them. Claude Code decides which sign-in it uses and",
    "         asks before using an API key. Usage billed this way is separate from a Claude",
    "         subscription. To use your subscription, unset them in this shell and start again.",
  ];
}

function exitGuidance(status: number): string[] {
  return [
    `Claude Code ended with status ${status}. Nothing was retried, and no other account, API key or provider was tried.`,
    "- Not signed in, or the sign-in expired: run `claude` yourself and sign in there (`/login`).",
    "  The sign-in always completes in Claude Code's own flow; this tool never sees it.",
    "- Usage limit reached: wait for the reset Claude Code reports, then start again.",
    "- API keys, Console accounts and cloud providers are billed separately from a subscription.",
    "  Choose one inside Claude Code only if you mean to pay that way.",
  ];
}

/**
 * Previews `request`, asks for confirmation, and runs Claude Code. Resolves with the process exit
 * code: Claude Code's own, or one of the `EXIT_*` codes when it was never started.
 */
export async function runHandoff(request: HandoffRequest, io: HandoffEnvironment): Promise<number> {
  const { env, stdout, log } = io;

  const checked = checkRequest(request.text);
  if (!checked.ok) {
    return refuse(
      io,
      "refused",
      EXIT_REFUSED,
      ["Refused: this request cannot be handed over.", ...checked.reasons.map(reason => `- ${reason}`)],
      { reasons: checked.reasons });
  }
  const prompt = checked.text;

  if (!request.dryRun && !io.interactive) {
    return refuse(io, "refused", EXIT_REFUSED, [
      "Refused: a person must be at the terminal to read the preview and confirm. Run this from an interactive terminal.",
    ], { reasons: ["not interactive"] });
  }
  if (!isDirectory(request.cwd)) {
    return refuse(io, "refused", EXIT_REFUSED,
      ["Refused: the working directory does not exist or is not a directory."],
      { reasons: ["bad working directory"] });
  }

  const binary = resolveClaudeBinary(env, request.claudeBinary);
  const version = binary === null ? null : probeVersion(binary, env);
  if (binary === null || version === null) {
    return refuse(io, "claude-unavailable", EXIT_CLAUDE_UNAVAILABLE, [
      "Claude Code was not found or did not report its version.",
      "Install the official CLI (https://code.claude.com/docs/en/setup) and make sure `claude` is on PATH.",
    ]);
  }

  const digest = createHash("sha256").update(prompt).digest("hex");
  const characters = [...prompt].length;
  const bytes = Buffer.byteLength(prompt, "utf8");
  stdout.write(`${[
    "",
    "Claude Code handoff -- review before anything starts",
    `Claude Code : ${displayPath(binary)}`,
    `Version     : ${version}`,
    `Directory   : ${request.cwd}`,
    `Request     : ${characters} characters, ${bytes} bytes, sha256 ${digest.slice(0, 12)}`,
    "--- request (this exact text becomes your first message in Claude Code) ---",
    prompt,
    "--- end of request ---",
    ...describeBilling(env),
    "Sign-in, permissions and usage limits are handled by Claude Code itself. This launcher",
    "reads, stores and passes on no credentials, adds no options, and does not retry.",
    "",
  ].join("\n")}\n`);
  log.record("previewed", {
    sha256: digest,
    characters,
    cliPath: binary,
    cliVersion: version,
    billingVariables: detectBillingVariables(env).map(variable => variable.name),
  });

  if (request.dryRun) {
    stdout.write("Dry run: nothing was launched.\n");
    return 0;
  }

  const confirmed = await io.confirm(`Type "${CONFIRM_PHRASE}" to start Claude Code with this request: `);
  if (!confirmed || io.signal?.aborted) {
    return refuse(io, "cancelled", EXIT_CANCELLED, ["Cancelled. Claude Code was not started."]);
  }

  return launch(binary, prompt, request.cwd, io, digest);
}

function launch(
  binary: string,
  prompt: string,
  cwd: string,
  io: HandoffEnvironment,
  digest: string,
): Promise<number> {
  const { stderr, log, signal } = io;
  return new Promise(resolve => {
    io.onLaunch?.();
    // The environment is inherited exactly as it is and the only argument is the request, so the
    // user's own settings, sign-in choice and permission mode all apply.
    const child = spawn(binary, [prompt], { cwd, env: io.env, stdio: "inherit", shell: false });
    log.record("launched", { sha256: digest, pid: child.pid ?? null });

    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), io.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
      killTimer.unref();
    };
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });

    child.once("error", error => {
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", stop);
      resolve(refuse(io, "launch-failed", EXIT_LAUNCH_FAILED, [
        `Could not start Claude Code (${(error as NodeJS.ErrnoException).code ?? "error"}).`,
      ]));
    });
    child.once("close", (code, closeSignal) => {
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", stop);
      const status = exitCodeFor(code, closeSignal);
      log.record("exited", { exitCode: status, signal: closeSignal });
      if (status !== 0) stderr.write(`${exitGuidance(status).join("\n")}\n`);
      resolve(status);
    });
  });
}

function refuse(
  io: Pick<HandoffEnvironment, "stderr" | "log">,
  event: string,
  code: number,
  lines: string[],
  fields: AuditFields = {},
): number {
  io.stderr.write(`${lines.join("\n")}\n`);
  io.log.record(event, { exitCode: code, ...fields });
  return code;
}
