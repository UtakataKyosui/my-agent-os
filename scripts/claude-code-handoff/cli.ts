#!/usr/bin/env node
// Open the official Claude Code on this machine with one request you have read and confirmed.
//
//     node scripts/claude-code-handoff/cli.ts --message "Summarise the open TODOs in this repo"
//     node scripts/claude-code-handoff/cli.ts --file request.md --cwd ~/work/project
//
// See README.md in this directory for what it does, what it refuses, and why.

import { readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { fileAuditLog, NO_AUDIT_LOG } from "./audit-log.ts";
import { CONFIRM_PHRASE, EXIT_REFUSED, runHandoff } from "./handoff.ts";
import { isCredentialFileName, MAX_REQUEST_BYTES } from "./request.ts";

const USAGE = `Usage: claude-code-handoff (--message <text> | --file <path>) [options]

Shows your request, waits for you to type "yes", then starts the official Claude Code with it.

Options:
  --message <text>      The request, as text.
  --file <path>         The request, read from a text file (up to ${MAX_REQUEST_BYTES / 1024} KiB).
  --cwd <dir>           Directory to start Claude Code in (default: the current directory).
  --dry-run             Show the preview and stop; nothing is launched.
  --claude-bin <path>   Use this claude binary instead of the one on PATH.
  --log-file <path>     Append a record of events (no request text, no credentials) to this file.
  -h, --help            Show this help.

Exit status: Claude Code's own; or 2 refused, 3 cancelled, 4 claude not found, 5 could not start.
`;

type Options = {
  message?: string;
  file?: string;
  cwd?: string;
  "dry-run"?: boolean;
  "claude-bin"?: string;
  "log-file"?: string;
  help?: boolean;
};

function readRequestFile(path: string): string {
  if (isCredentialFileName(basename(path))) {
    throw new Error(`${basename(path)} is a credential file and is never handed over.`);
  }
  const size = statSync(path).size;
  if (size > MAX_REQUEST_BYTES) throw new Error(`${path} is larger than ${MAX_REQUEST_BYTES / 1024} KiB.`);
  return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
}

function fail(message: string): number {
  process.stderr.write(`${message}\n\n${USAGE}`);
  return EXIT_REFUSED;
}

async function main(): Promise<number> {
  let options: Options;
  try {
    options = parseArgs({
      options: {
        message: { type: "string" },
        file: { type: "string" },
        cwd: { type: "string" },
        "dry-run": { type: "boolean" },
        "claude-bin": { type: "string" },
        "log-file": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
    }).values;
  } catch (error) {
    return fail((error as Error).message);
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if ((options.message === undefined) === (options.file === undefined)) {
    return fail("Give the request with exactly one of --message or --file.");
  }

  let text: string;
  try {
    text = options.message ?? readRequestFile(options.file!);
  } catch (error) {
    return fail(`Cannot read the request: ${(error as Error).message}`);
  }

  // Ctrl-C belongs to Claude Code once it is running, and it reaches Claude Code directly because
  // both share the terminal; handling it here as well would make a single press count twice.
  const abort = new AbortController();
  let launched = false;
  process.on("SIGINT", () => {
    if (!launched) abort.abort();
  });
  for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => abort.abort());

  const code = await runHandoff(
    {
      text,
      cwd: resolve(options.cwd ?? process.cwd()),
      dryRun: options["dry-run"],
      claudeBinary: options["claude-bin"] === undefined ? undefined : resolve(options["claude-bin"]),
    },
    {
      env: process.env,
      stdout: process.stdout,
      stderr: process.stderr,
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      confirm: prompt => confirmOnTerminal(prompt, abort.signal),
      log: options["log-file"] === undefined ? NO_AUDIT_LOG : fileAuditLog(resolve(options["log-file"])),
      signal: abort.signal,
      onLaunch: () => {
        launched = true;
      },
    },
  );
  return code;
}

/** Asks `prompt` on the terminal; true only for the exact confirmation word. EOF, Ctrl-C and abort all mean no. */
function confirmOnTerminal(prompt: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(done => {
    const lines = createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    const finish = (value: boolean) => {
      if (answered) return;
      answered = true;
      lines.close();
      done(value);
    };
    lines.on("close", () => finish(false));
    lines.on("SIGINT", () => finish(false));
    lines.question(prompt, { signal }, answer => finish(answer.trim() === CONFIRM_PHRASE));
    signal.addEventListener("abort", () => finish(false), { once: true });
  });
}

main().then(
  code => process.exit(code),
  error => {
    process.stderr.write(`Unexpected error: ${(error as Error).message}\n`);
    process.exit(1);
  },
);
