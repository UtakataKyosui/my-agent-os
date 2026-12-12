#!/usr/bin/env node
// A stand-in for the `claude` binary, used only by handoff tests. It never contacts any service.
//
// FAKE_CLAUDE_RECORD  file that receives one JSON line per invocation: { argv, env, cwd }
// FAKE_CLAUDE_EXIT    exit status to finish with (default 0)
// FAKE_CLAUDE_HOLD    "1" to stay running until signalled
// FAKE_CLAUDE_IGNORE_TERM  "1" to ignore SIGTERM (only SIGKILL ends it)
"use strict";
const fs = require("node:fs");
const env = process.env;

if (process.argv[2] === "--version") {
  process.stdout.write("9.9.9 (Claude Code, fake)\n");
  process.exit(0);
}
if (env.FAKE_CLAUDE_RECORD) {
  fs.appendFileSync(
    env.FAKE_CLAUDE_RECORD,
    JSON.stringify({ argv: process.argv.slice(2), env, cwd: process.cwd() }) + "\n",
  );
}
if (env.FAKE_CLAUDE_IGNORE_TERM === "1") process.on("SIGTERM", () => {});
if (env.FAKE_CLAUDE_HOLD === "1") {
  setInterval(() => {}, 1000);
} else {
  process.exit(Number(env.FAKE_CLAUDE_EXIT || 0));
}
