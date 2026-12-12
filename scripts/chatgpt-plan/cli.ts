#!/usr/bin/env node

// `pnpm chatgpt-plan`: run prompts through your own ChatGPT plan with the official Codex app-server,
// after an explicit, app-specific Sign in with ChatGPT. Local use only; see docs/chatgpt-plan-local.md.
//
//   pnpm chatgpt-plan signin [--new-account] [--profile <client_id>] [--no-open]
//   pnpm chatgpt-plan enable-plan [--profile <client_id>]
//   pnpm chatgpt-plan status [--json]
//   pnpm chatgpt-plan models [--profile <client_id>]
//   pnpm chatgpt-plan run [--model <slug>] [--thread <id>] [--profile <client_id>] <prompt...>
//   pnpm chatgpt-plan verify [--profile <client_id>]
//   pnpm chatgpt-plan signout [--profile <client_id>]
//
// Exit codes: 0 success, 1 failure, 2 usage error, 3 usage limit reached, 4 sign-in needed.

import { execFile } from "node:child_process";
import { parseArgs } from "node:util";
import { defaultCodexCommand, type CodexCommand } from "./app-server.ts";
import { ChatGptPlanError, describeFailure } from "./errors.ts";
import type { FetchFn } from "./oauth.ts";
import { listModels, runPrompt } from "./run.ts";
import { PlanSession, type SessionDeps } from "./session.ts";
import { resolveTarget, signIn, signOut, type SignInDeps } from "./signin.ts";
import {
  ChatGptPlanStore,
  defaultRoot,
  expiresAtMs,
  planUsageOf,
  type ProfileRecord,
} from "./store.ts";

export interface CliIo {
  out: (text: string) => void;
  err: (line: string) => void;
  env: NodeJS.ProcessEnv;
  store: ChatGptPlanStore;
  fetchFn: FetchFn;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  openUrl: (url: string) => Promise<void>;
  codex: CodexCommand;
  cwd: string;
  callbackPort?: number;
  callbackTimeoutMs?: number;
}

function openInBrowser(url: string): Promise<void> {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["rundll32", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  return new Promise((resolve, reject) => {
    execFile(command as string, args, error => (error === null ? resolve() : reject(error)));
  });
}

export function defaultIo(): CliIo {
  return {
    out: text => process.stdout.write(text),
    err: line => process.stderr.write(`${line}\n`),
    env: process.env,
    store: new ChatGptPlanStore(defaultRoot()),
    fetchFn: fetch,
    now: () => Date.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    openUrl: openInBrowser,
    codex: defaultCodexCommand(),
    cwd: process.cwd(),
  };
}

const HELP = `Usage: pnpm chatgpt-plan <command>

  signin [--new-account] [--profile <client_id>] [--no-open]
      Sign in with ChatGPT in your browser. Grants identity and, if you allow it, ChatGPT plan usage.
  enable-plan [--profile <client_id>]
      Ask again for the permission to use your ChatGPT plan (after an earlier decline).
  status [--json]
      Show each saved connection: identity, and whether ChatGPT plan usage is granted.
  models [--profile <client_id>]
      List the models your connection can use.
  run [--model <slug>] [--thread <id>] [--profile <client_id>] <prompt...>
      Run one prompt through your ChatGPT plan with Codex app-server.
  verify [--profile <client_id>]
      Run a fixed prompt end to end and check that the turn completes.
  signout [--profile <client_id>]
      Revoke the session and clear the saved tokens.

Local use only. Nothing falls back to an API key.`;

const OPTIONS = {
  "new-account": { type: "boolean" },
  "no-open": { type: "boolean" },
  profile: { type: "string" },
  model: { type: "string" },
  thread: { type: "string" },
  json: { type: "boolean" },
} as const;

function exitCodeFor(error: unknown): number {
  if (!(error instanceof ChatGptPlanError)) return 1;
  if (error.recovery === "manage_usage") return 3;
  if (error.recovery === "sign_in_again" || error.recovery === "enable_plan_usage") return 4;
  return 1;
}

async function selectedClientId(
  io: CliIo,
  profile: string | undefined,
): Promise<string> {
  const clientId = profile ?? (await io.store.activeClientId());
  if (clientId === undefined) {
    throw new ChatGptPlanError("not_signed_in", "No ChatGPT connection is saved yet.", {
      recovery: "sign_in_again",
    });
  }
  return clientId;
}

function summarize(record: ProfileRecord, active: boolean, nowMs: number): string {
  const usage = planUsageOf(record);
  const label =
    usage === "enabled"
      ? "ChatGPT plan usage: granted"
      : usage === "identity_only"
        ? "ChatGPT plan usage: NOT granted (identity only)"
        : "ChatGPT plan usage: not connected";
  const expiry = expiresAtMs(record);
  const expires =
    record.access_token === undefined || expiry === undefined
      ? "no access token"
      : expiry > nowMs
        ? `access token valid for ${Math.round((expiry - nowMs) / 60_000)} min`
        : "access token expired (renewed on next use)";
  return `${active ? "*" : " "} ${record.client_id}  ${record.email ?? "(no email)"}  ${label}  [${record.status}; ${expires}]`;
}

export async function main(argv: string[], overrides: Partial<CliIo> = {}): Promise<number> {
  const io: CliIo = { ...defaultIo(), ...overrides };
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    io.out(`${HELP}\n`);
    return command === undefined ? 2 : 0;
  }

  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const { values, positionals } = parsed;

  const sessionDeps: SessionDeps = {
    store: io.store,
    fetchFn: io.fetchFn,
    now: io.now,
    sleep: io.sleep,
  };
  const signInDeps: SignInDeps = {
    ...sessionDeps,
    openUrl: io.openUrl,
    log: line => io.err(line),
    ...(io.callbackPort === undefined ? {} : { callbackPort: io.callbackPort }),
    ...(io.callbackTimeoutMs === undefined ? {} : { callbackTimeoutMs: io.callbackTimeoutMs }),
  };

  try {
    switch (command) {
      case "signin":
      case "enable-plan": {
        const enable = command === "enable-plan";
        const target = enable
          ? { kind: "existing" as const, clientId: await selectedClientId(io, values.profile) }
          : await resolveTarget(io.store, {
              ...(values.profile === undefined ? {} : { profile: values.profile }),
              ...(values["new-account"] === undefined ? {} : { newAccount: values["new-account"] }),
            });
        const result = await signIn(signInDeps, {
          target,
          ...(enable ? { prompt: "consent" as const } : {}),
          ...(values["no-open"] === true ? { printUrlOnly: true } : {}),
        });
        if (result.outcome === "denied") {
          io.err("Sign-in was declined. Nothing was saved or changed, and no code was exchanged.");
          return 1;
        }
        io.out(`${summarize(result.profile, true, io.now())}\n`);
        if (result.planUsage !== "enabled") {
          io.err(
            "Signed in, but you did not allow ChatGPT plan usage. This connection proves who you are and cannot run prompts. " +
              "Run `pnpm chatgpt-plan enable-plan` to allow it; nothing else is used instead.",
          );
        }
        return 0;
      }

      case "status": {
        const profiles = await io.store.listProfiles();
        const active = await io.store.activeClientId();
        if (values.json === true) {
          // Never the tokens: identity and permission state only.
          io.out(
            `${JSON.stringify(
              profiles.map(record => ({
                client_id: record.client_id,
                email: record.email,
                status: record.status,
                active: record.client_id === active,
                plan_usage: planUsageOf(record),
                scopes: record.scopes,
              })),
              null,
              2,
            )}\n`,
          );
          return 0;
        }
        if (profiles.length === 0) io.out("No ChatGPT connection is saved. Run `pnpm chatgpt-plan signin`.\n");
        for (const record of profiles) {
          io.out(`${summarize(record, record.client_id === active, io.now())}\n`);
        }
        io.out(`host: ${await io.store.hostId()}\n`);
        return 0;
      }

      case "models": {
        const session = new PlanSession(sessionDeps, await selectedClientId(io, values.profile));
        for (const model of await listModels(io.fetchFn, await session.accessToken())) {
          io.out(`${model.slug}\t${model.displayName}\n`);
        }
        return 0;
      }

      case "run":
      case "verify": {
        const verify = command === "verify";
        const prompt = verify ? "Reply with exactly: Token sharing works." : positionals.join(" ");
        if (prompt.trim() === "") {
          io.err("Give the prompt to run: pnpm chatgpt-plan run <prompt...>");
          return 2;
        }
        const clientId = await selectedClientId(io, values.profile);
        const result = await runPrompt(
          {
            session: new PlanSession(sessionDeps, clientId),
            fetchFn: io.fetchFn,
            codex: io.codex,
            codexHome: await io.store.codexHome(clientId),
            cwd: io.cwd,
          },
          {
            prompt,
            ...(values.model === undefined ? {} : { model: values.model }),
            ...(values.thread === undefined ? {} : { threadId: values.thread }),
            ...(verify ? {} : { onDelta: delta => io.out(delta) }),
          },
        );
        if (verify) {
          if (!result.text.includes("Token sharing works.")) {
            io.err(`FAIL: the turn completed, but the reply was unexpected (model ${result.model}).`);
            return 1;
          }
          io.out(`PASS: a turn completed through your ChatGPT plan (model ${result.model}).\n`);
        } else {
          io.out("\n");
        }
        io.err(`thread: ${result.threadId} (resume with --thread)`);
        return 0;
      }

      case "signout": {
        const { revoked } = await signOut(signInDeps, await selectedClientId(io, values.profile));
        io.out("Signed out. Local tokens were cleared.\n");
        if (!revoked) {
          io.err(
            "Remote revocation was not confirmed. Disconnect this app in ChatGPT Settings to be sure.",
          );
        }
        return 0;
      }

      default:
        io.err(`Unknown command: ${command}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof ChatGptPlanError) {
      io.err(describeFailure(error));
    } else {
      io.err(`Unexpected failure: ${error instanceof Error ? error.name : "unknown error"}`);
    }
    return exitCodeFor(error);
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
