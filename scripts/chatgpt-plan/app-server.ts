// Runs one conversation turn through the official Codex app-server, which sends the user's OAuth
// access token to the Responses API (https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server).
//
// The child process gets a minimal environment: the access token as ACCESS_TOKEN, and an isolated
// CODEX_HOME that belongs to this connection. Neither Codex's own auth file nor an API key from the
// parent environment can reach it, so a request can only ever be paid for by the ChatGPT plan.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { APP_NAME, APP_SERVER_ARGS, APP_TITLE, APP_VERSION } from "./constants.ts";
import { ChatGptPlanError, classifyAppServerFailure } from "./errors.ts";

/** How to launch Codex. Tests point this at a fake app-server script. */
export interface CodexCommand {
  command: string;
  args: readonly string[];
}

/** `override` is `CHATGPT_PLAN_CODEX_BIN`; without it `codex` is found on `PATH`. */
export function defaultCodexCommand(
  override: string | undefined = process.env.CHATGPT_PLAN_CODEX_BIN,
): CodexCommand {
  return { command: override ?? "codex", args: [] };
}

// What the child may inherit. Everything else, including OPENAI_API_KEY, CODEX_API_KEY and any
// other credential in the parent environment, is dropped.
const INHERITED = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

export function buildChildEnv(options: {
  accessToken: string;
  codexHome: string;
  parent?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  const parent = options.parent ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const key of INHERITED) {
    const value = parent[key];
    if (value !== undefined) env[key] = value;
  }
  env.CODEX_HOME = options.codexHome;
  env.ACCESS_TOKEN = options.accessToken;
  return env;
}

/** A Codex-owned credential file in this connection's home would be an auth-file reuse. */
export async function assertNoCodexAuthFile(codexHome: string): Promise<void> {
  const present = await access(join(codexHome, "auth.json")).then(
    () => true,
    () => false,
  );
  if (present) {
    throw new ChatGptPlanError(
      "codex_auth_file_present",
      "The isolated Codex home contains an auth.json. This runner never uses Codex's own credentials; remove that file.",
      { recovery: "fix_configuration" },
    );
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC over newline-delimited stdio (no "jsonrpc" field, per the app-server protocol)
// ---------------------------------------------------------------------------

type Notification = { method: string; params?: Record<string, unknown> };

class AppServerConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  private readonly listeners: ((message: Notification) => void)[] = [];
  readonly exited: Promise<number | null>;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stderr.resume(); // Diagnostics are not read: they could echo request contents.
    createInterface({ input: child.stdout }).on("line", line => this.receive(line));
    this.exited = new Promise(resolve => {
      child.once("exit", code => {
        for (const entry of this.pending.values()) {
          entry.reject(new ChatGptPlanError("app_server_exited", "Codex app-server exited.", { recovery: "stop" }));
        }
        this.pending.clear();
        resolve(code);
      });
      child.once("error", () => resolve(null));
    });
  }

  onNotification(listener: (message: Notification) => void): void {
    this.listeners.push(listener);
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ChatGptPlanError("app_server_timeout", `Codex app-server did not answer ${method}.`, { recovery: "retry_later" }));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send(params === undefined ? { method } : { method, params });
  }

  private send(message: unknown): void {
    if (!this.child.stdin.destroyed) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method } = message;
    if (typeof method === "string" && id !== undefined) {
      // A request from the server (an approval, a tool call, a token refresh). This runner starts
      // threads that never ask, and answers anything that does with a refusal rather than guessing.
      this.send({ id, error: { code: -32601, message: "Not supported by this runner." } });
      return;
    }
    if (typeof method === "string") {
      for (const listener of this.listeners) {
        listener({ method, params: message.params as Record<string, unknown> | undefined });
      }
      return;
    }
    const waiting = typeof id === "number" ? this.pending.get(id) : undefined;
    if (waiting === undefined) return;
    this.pending.delete(id as number);
    if (message.error !== undefined) {
      waiting.reject(
        new ChatGptPlanError("app_server_error", "Codex app-server rejected a request.", {
          recovery: "stop",
        }),
      );
    } else {
      waiting.resolve(message.result);
    }
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill("SIGTERM"), 2_000);
    const killer = setTimeout(() => this.child.kill("SIGKILL"), 5_000);
    try {
      await this.exited;
    } finally {
      clearTimeout(timer);
      clearTimeout(killer);
    }
  }
}

// ---------------------------------------------------------------------------
// One turn
// ---------------------------------------------------------------------------

export interface TurnResult {
  /** Only `completed` is success; `failed` and `interrupted` are not. */
  status: "completed" | "failed" | "interrupted";
  text: string;
  threadId: string;
  /** Present when the turn did not complete. */
  failure?: ChatGptPlanError;
}

export interface TurnOptions {
  codex: CodexCommand;
  accessToken: string;
  codexHome: string;
  prompt: string;
  model?: string;
  cwd: string;
  /** Resume this thread (after restarting app-server with a renewed token) instead of starting one. */
  threadId?: string;
  onDelta?: (delta: string) => void;
  timeoutMs?: number;
  parentEnv?: NodeJS.ProcessEnv;
}

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  await assertNoCodexAuthFile(options.codexHome);
  const child = spawn(options.codex.command, [...options.codex.args, ...APP_SERVER_ARGS], {
    env: buildChildEnv({
      accessToken: options.accessToken,
      codexHome: options.codexHome,
      ...(options.parentEnv === undefined ? {} : { parent: options.parentEnv }),
    }),
    stdio: ["pipe", "pipe", "pipe"],
    cwd: options.cwd,
  });
  const spawnFailed = new Promise<never>((_, reject) => {
    child.once("error", () =>
      reject(
        new ChatGptPlanError(
          "codex_not_found",
          "Could not start `codex app-server`. Install the Codex CLI or set CHATGPT_PLAN_CODEX_BIN.",
          { recovery: "fix_configuration" },
        ),
      ),
    );
  });
  const connection = new AppServerConnection(child);

  const agentMessages: string[] = [];
  let deltas = "";
  let lastError: { message?: string; info?: unknown } | undefined;
  let finishTurn!: (turn: Record<string, unknown>) => void;
  const turnDone = new Promise<Record<string, unknown>>(resolve => (finishTurn = resolve));
  connection.onNotification(({ method, params }) => {
    if (method === "item/agentMessage/delta" && typeof params?.delta === "string") {
      deltas += params.delta;
      options.onDelta?.(params.delta);
    } else if (method === "item/completed") {
      const item = params?.item as { type?: string; text?: string } | undefined;
      if (item?.type === "agentMessage" && typeof item.text === "string") {
        agentMessages.push(item.text);
      }
    } else if (method === "error" && params?.willRetry !== true) {
      const error = params?.error as { message?: string; codexErrorInfo?: unknown } | undefined;
      lastError = { message: error?.message, info: error?.codexErrorInfo };
    } else if (method === "turn/completed") {
      finishTurn((params?.turn ?? {}) as Record<string, unknown>);
    }
  });

  const requestTimeout = 30_000;
  try {
    return await Promise.race([
      spawnFailed,
      (async (): Promise<TurnResult> => {
        await connection.request(
          "initialize",
          { clientInfo: { name: APP_NAME, title: APP_TITLE, version: APP_VERSION } },
          requestTimeout,
        );
        connection.notify("initialized");

        // A resumed thread is pinned to the same no-approval, read-only policy as a new one.
        const policy = { cwd: options.cwd, approvalPolicy: "never", sandbox: "read-only" };
        let threadId = options.threadId;
        if (threadId === undefined) {
          const started = (await connection.request(
            "thread/start",
            { ...(options.model === undefined ? {} : { model: options.model }), ...policy },
            requestTimeout,
          )) as { thread?: { id?: string } };
          threadId = started.thread?.id;
        } else {
          await connection.request("thread/resume", { threadId, ...policy }, requestTimeout);
        }
        if (typeof threadId !== "string") {
          throw new ChatGptPlanError("thread_missing", "Codex app-server did not return a thread.", {
            recovery: "stop",
          });
        }

        await connection.request(
          "turn/start",
          {
            threadId,
            input: [{ type: "text", text: options.prompt, text_elements: [] }],
          },
          requestTimeout,
        );
        const timeout = new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () =>
              reject(
                new ChatGptPlanError("turn_timeout", "The turn did not finish in time.", {
                  recovery: "retry_later",
                }),
              ),
            options.timeoutMs ?? 10 * 60_000,
          );
          timer.unref();
        });
        const turn = await Promise.race([turnDone, timeout, connection.exited.then(() => {
          throw new ChatGptPlanError("app_server_exited", "Codex app-server exited mid-turn.", {
            recovery: "retry_later",
          });
        })]);

        const status = turn.status;
        const text = agentMessages.length > 0 ? agentMessages.join("\n") : deltas;
        if (status === "completed") return { status, text, threadId };
        const turnError = turn.error as { message?: string; codexErrorInfo?: unknown } | null | undefined;
        const failure = classifyAppServerFailure(
          turnError?.message ?? lastError?.message,
          turnError?.codexErrorInfo ?? lastError?.info,
        );
        return {
          status: status === "interrupted" ? "interrupted" : "failed",
          text,
          threadId,
          failure,
        };
      })(),
    ]);
  } finally {
    await connection.close();
  }
}
