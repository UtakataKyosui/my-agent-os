// One prompt through the user's ChatGPT plan: pick a token, run the turn, and recover from an
// expired token by renewing it, restarting app-server and resuming the thread, exactly once.
// Any other failure is reported as it is. There is no fallback to an API key or to another path.

import { runTurn, type CodexCommand } from "./app-server.ts";
import { RESOURCE } from "./constants.ts";
import { ChatGptPlanError, classifyHttpFailure } from "./errors.ts";
import type { FetchFn } from "./oauth.ts";
import type { PlanSession } from "./session.ts";

export interface ModelEntry {
  slug: string;
  displayName: string;
}

/**
 * The account's model catalog, with the same access token that inference uses. Codex app-server's
 * own `model/list` may answer from a bundled catalog and is not an entitlement check.
 */
export async function listModels(fetchFn: FetchFn, accessToken: string): Promise<ModelEntry[]> {
  let response: Response;
  try {
    response = await fetchFn(`${RESOURCE}/models`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    });
  } catch (error) {
    throw new ChatGptPlanError("network_error", "Could not reach the models endpoint.", {
      recovery: "retry_later",
      cause: error,
    });
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    throw classifyHttpFailure(response.status, body, response.headers.get("x-request-id") ?? undefined);
  }
  const models = (body as { models?: unknown } | undefined)?.models;
  if (!Array.isArray(models)) return [];
  return models
    .filter((model): model is Record<string, unknown> => typeof model === "object" && model !== null)
    .filter(model => model.visibility === "list" && typeof model.slug === "string")
    .map(model => ({
      slug: model.slug as string,
      displayName: typeof model.display_name === "string" ? model.display_name : (model.slug as string),
    }));
}

export interface RunDeps {
  session: PlanSession;
  fetchFn: FetchFn;
  codex: CodexCommand;
  codexHome: string;
  cwd: string;
  parentEnv?: NodeJS.ProcessEnv;
}

export interface RunOptions {
  prompt: string;
  model?: string;
  threadId?: string;
  onDelta?: (delta: string) => void;
}

export interface RunResult {
  text: string;
  threadId: string;
  model: string;
}

export async function runPrompt(deps: RunDeps, options: RunOptions): Promise<RunResult> {
  let accessToken = await deps.session.accessToken();

  let model = options.model;
  if (model === undefined) {
    const [first] = await listModels(deps.fetchFn, accessToken);
    if (first === undefined) {
      throw new ChatGptPlanError("no_models", "No models are available for this connection.", {
        recovery: "stop",
      });
    }
    model = first.slug;
  }

  const attempt = (token: string, threadId: string | undefined) =>
    runTurn({
      codex: deps.codex,
      accessToken: token,
      codexHome: deps.codexHome,
      prompt: options.prompt,
      model,
      cwd: deps.cwd,
      ...(threadId === undefined ? {} : { threadId }),
      ...(options.onDelta === undefined ? {} : { onDelta: options.onDelta }),
      ...(deps.parentEnv === undefined ? {} : { parentEnv: deps.parentEnv }),
    });

  let result = await attempt(accessToken, options.threadId);
  if (
    result.status !== "completed" &&
    result.failure?.recovery === "sign_in_again" &&
    result.failure.code === "unauthorized"
  ) {
    // The token was refused: renew it once, restart app-server with it and resume the saved thread.
    accessToken = await deps.session.accessToken({ rejected: accessToken });
    result = await attempt(accessToken, result.threadId);
  }
  if (result.status !== "completed") {
    throw (
      result.failure ??
      new ChatGptPlanError("turn_failed", "The turn did not complete.", { recovery: "stop" })
    );
  }
  return { text: result.text, threadId: result.threadId, model };
}
