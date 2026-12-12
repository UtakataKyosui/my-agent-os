// A stand-in for `codex app-server`, for the tests only. It speaks the same newline-delimited
// JSON-RPC subset the runner uses and records what it was given, so the tests can assert on the
// launch arguments, the environment it inherited and the message sequence.
//
//   node fake-app-server.ts --record=<file> [--mode=<mode>] [--reject=<token>] app-server ...
//
// Modes: ok (default), usage-limit, unauthorized (refuses every token), server-request, hang.

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined =>
  argv.find(argument => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
const mode = flag("mode") ?? "ok";
const recordPath = flag("record");
const rejected = flag("reject");

function record(entry: unknown): void {
  if (recordPath !== undefined) appendFileSync(recordPath, `${JSON.stringify(entry)}\n`);
}

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

record({
  kind: "start",
  argv,
  envKeys: Object.keys(process.env).toSorted(),
  accessToken: process.env.ACCESS_TOKEN,
  codexHome: process.env.CODEX_HOME,
});

let turnCount = 0;
function startTurn(threadId: string): void {
  const turnId = `turn_${++turnCount}`;
  const failure =
    mode === "usage-limit"
      ? { message: "usage limit", codexErrorInfo: "usageLimitExceeded" }
      : mode === "unauthorized" || (rejected !== undefined && process.env.ACCESS_TOKEN === rejected)
        ? { message: "unauthorized", codexErrorInfo: "unauthorized" }
        : undefined;
  const turn = { id: turnId, items: [], status: "inProgress" };
  setTimeout(() => {
    if (mode === "hang") return;
    if (failure !== undefined) {
      send({
        method: "error",
        params: { error: failure, threadId, turnId, willRetry: false },
      });
      send({
        method: "turn/completed",
        params: { threadId, turn: { ...turn, status: "failed", error: failure } },
      });
      return;
    }
    send({
      method: "item/agentMessage/delta",
      params: { delta: "Token sharing ", itemId: "item_1", threadId, turnId },
    });
    send({
      method: "item/agentMessage/delta",
      params: { delta: "works.", itemId: "item_1", threadId, turnId },
    });
    send({
      method: "item/completed",
      params: {
        item: { type: "agentMessage", id: "item_1", text: "Token sharing works." },
        threadId,
        turnId,
      },
    });
    send({
      method: "turn/completed",
      params: { threadId, turn: { ...turn, status: "completed" } },
    });
  }, 5);
  send({ id: pendingTurnRequest, result: { turn } });
}

let pendingTurnRequest: unknown;
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line) as {
    id?: unknown;
    method?: string;
    params?: { threadId?: string };
    result?: unknown;
    error?: unknown;
  };
  record({ kind: "message", message });
  if (message.method === undefined) return; // A reply to a request this fake sent.
  switch (message.method) {
    case "initialize":
      send({
        id: message.id,
        result: { userAgent: "fake", codexHome: "", platformFamily: "unix", platformOs: "macos" },
      });
      break;
    case "thread/start":
      send({ id: message.id, result: { thread: { id: "thr_1" } } });
      break;
    case "thread/resume":
      send({ id: message.id, result: { thread: { id: message.params?.threadId } } });
      break;
    case "turn/start":
      pendingTurnRequest = message.id;
      if (mode === "server-request") {
        send({ id: "srv_1", method: "item/commandExecution/requestApproval", params: {} });
      }
      startTurn(message.params?.threadId ?? "thr_1");
      break;
    default:
      break;
  }
});
