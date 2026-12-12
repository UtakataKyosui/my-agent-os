// Failure taxonomy for the ChatGPT plan flow.
//
// Every failure is a `ChatGptPlanError` with a stable `code` and one `recovery`. None of them
// switches to another billing path: a ChatGPT plan failure stops the request, and the only places
// that could pay for inference differently (an API key) are never consulted by this module.
//
// Messages are fixed strings. They carry the HTTP status, the machine-readable code and the request
// ID, and never a response body, a token or an authorization URL.

export type Recovery =
  /** Point the user at ChatGPT Settings → Usage. */
  | "manage_usage"
  /** The saved connection is unusable; repeat the app's own sign-in. */
  | "sign_in_again"
  /** Only the identity was granted; the user has to opt in to plan usage explicitly. */
  | "enable_plan_usage"
  /** A temporary failure; credentials stay, retry later with bounded backoff. */
  | "retry_later"
  /** The request itself is invalid; do not resend the same body. */
  | "fix_request"
  /** The client or the setup is misconfigured. */
  | "fix_configuration"
  /** A policy or eligibility restriction. Explain it; do not loop. */
  | "stop";

export class ChatGptPlanError extends Error {
  readonly code: string;
  readonly recovery: Recovery;
  readonly status: number | undefined;
  readonly requestId: string | undefined;

  constructor(
    code: string,
    message: string,
    options: { recovery: Recovery; status?: number; requestId?: string; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ChatGptPlanError";
    this.code = code;
    this.recovery = options.recovery;
    this.status = options.status;
    this.requestId = options.requestId;
  }
}

interface CodeRule {
  recovery: Recovery;
  message: string;
}

// The documented Responses-layer codes: https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery
const CODE_RULES: Record<string, CodeRule> = {
  subscription_sharing_user_not_eligible: {
    recovery: "stop",
    message: "ChatGPT plan usage is unavailable for this user, workspace or policy.",
  },
  subscription_sharing_usage_limit_exceeded: {
    recovery: "manage_usage",
    message:
      "ChatGPT plan usage limit reached. New requests are paused; review ChatGPT Settings → Usage.",
  },
  subscription_sharing_usage_unavailable: {
    recovery: "retry_later",
    message: "Usage availability could not be checked. Try again later.",
  },
  subscription_sharing_unsupported_capability: {
    recovery: "fix_request",
    message: "The request uses a capability that ChatGPT plan usage does not support.",
  },
  subscription_sharing_route_not_supported: {
    recovery: "fix_configuration",
    message: "ChatGPT plan usage does not support this method or endpoint.",
  },
  subscription_sharing_invalid_user: {
    recovery: "sign_in_again",
    message: "The subscriber context could not be validated. Sign in again.",
  },
  chatpass_v2_scope_not_authorized: {
    recovery: "fix_configuration",
    message: "The signed permission context does not authorize this operation.",
  },
  chatpass_v2_invalid_authorization_context: {
    recovery: "fix_configuration",
    message: "The signed permission context does not authorize this operation.",
  },
  subscription_sharing_user_unavailable: {
    recovery: "retry_later",
    message: "User or workspace information is temporarily unavailable. Try again later.",
  },
};

// Codex app-server reports failures as `codexErrorInfo` (see the generated protocol schema).
const CODEX_ERROR_RULES: Record<string, { code: string; recovery: Recovery; message: string }> = {
  usageLimitExceeded: {
    code: "subscription_sharing_usage_limit_exceeded",
    recovery: "manage_usage",
    message:
      "ChatGPT plan usage limit reached. New requests are paused; review ChatGPT Settings → Usage.",
  },
  unauthorized: {
    code: "unauthorized",
    recovery: "sign_in_again",
    message: "The access token was not accepted.",
  },
  modelNotFound: {
    code: "model_not_found",
    recovery: "fix_request",
    message: "The selected model is not available to this account.",
  },
  badRequest: {
    code: "bad_request",
    recovery: "fix_request",
    message: "The request was rejected as invalid.",
  },
  serverOverloaded: {
    code: "server_overloaded",
    recovery: "retry_later",
    message: "The service is overloaded. Try again later.",
  },
  rateLimitExceeded: {
    code: "rate_limited",
    recovery: "retry_later",
    message: "Rate limited. Try again later.",
  },
  internalServerError: {
    code: "internal_server_error",
    recovery: "retry_later",
    message: "The service failed temporarily. Try again later.",
  },
};

const KNOWN_CODE = /\b(subscription_sharing_[a-z_]+|chatpass_v2_[a-z_]+)\b/;

/** Finds a documented ChatGPT plan error code inside free-form diagnostic text, if there is one. */
export function findPlanErrorCode(text: string | undefined): string | undefined {
  const found = text?.match(KNOWN_CODE)?.[1];
  return found !== undefined && found in CODE_RULES ? found : undefined;
}

function fromCode(code: string, status: number | undefined, requestId: string | undefined) {
  const rule = CODE_RULES[code]!;
  return new ChatGptPlanError(code, rule.message, {
    recovery: rule.recovery,
    ...(status === undefined ? {} : { status }),
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/**
 * Classifies a non-2xx answer of the Responses API or the models endpoint. The body is read for its
 * structured `error.code` (or a `{"detail": ...}` admission message) and is never echoed back.
 */
export function classifyHttpFailure(
  status: number,
  body: unknown,
  requestId?: string,
): ChatGptPlanError {
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const error = record.error;
  const code =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>).code
      : undefined;
  if (typeof code === "string" && code in CODE_RULES) return fromCode(code, status, requestId);
  const detail = typeof record.detail === "string" ? findPlanErrorCode(record.detail) : undefined;
  if (detail !== undefined) return fromCode(detail, status, requestId);

  const base = { status, ...(requestId === undefined ? {} : { requestId }) };
  if (status === 401) {
    return new ChatGptPlanError(
      "admission_unauthorized",
      "The signed identity or the direct permission was not accepted (HTTP 401).",
      { recovery: "sign_in_again", ...base },
    );
  }
  if (status === 403) {
    return new ChatGptPlanError(
      "admission_forbidden",
      "A policy or permission check, such as the permitted serving region, prevented admission (HTTP 403).",
      { recovery: "stop", ...base },
    );
  }
  if (status === 503) {
    return new ChatGptPlanError(
      "direct_routing_unavailable",
      "Direct routing is unavailable or not enabled (HTTP 503). Try again later.",
      { recovery: "retry_later", ...base },
    );
  }
  if (status === 429 || status >= 500) {
    return new ChatGptPlanError(
      "service_unavailable",
      `The service is temporarily unavailable (HTTP ${status}). Try again later.`,
      { recovery: "retry_later", ...base },
    );
  }
  return new ChatGptPlanError("request_failed", `The request failed (HTTP ${status}).`, {
    recovery: "stop",
    ...base,
  });
}

/**
 * Classifies a failed turn or an `error` notification of Codex app-server. `codexErrorInfo` is a
 * string, or an object keyed by the variant (`{ httpConnectionFailed: { httpStatusCode } }`).
 */
export function classifyAppServerFailure(
  message: string | undefined,
  codexErrorInfo: unknown,
): ChatGptPlanError {
  const documented = findPlanErrorCode(message);
  if (documented !== undefined) return fromCode(documented, undefined, undefined);

  if (typeof codexErrorInfo === "string" && codexErrorInfo in CODEX_ERROR_RULES) {
    const rule = CODEX_ERROR_RULES[codexErrorInfo]!;
    return new ChatGptPlanError(rule.code, rule.message, { recovery: rule.recovery });
  }
  if (typeof codexErrorInfo === "object" && codexErrorInfo !== null) {
    const [variant, detail] = Object.entries(codexErrorInfo)[0] ?? [];
    const status =
      typeof detail === "object" && detail !== null
        ? (detail as { httpStatusCode?: unknown }).httpStatusCode
        : undefined;
    if (typeof status === "number") return classifyHttpFailure(status, undefined);
    if (typeof variant === "string") {
      return new ChatGptPlanError(
        variant,
        "The connection to the service failed. Try again later.",
        { recovery: "retry_later" },
      );
    }
  }
  return new ChatGptPlanError("turn_failed", "The turn did not complete.", { recovery: "stop" });
}

/** The one-line text the CLI prints for a failure, with what the user can do next. */
export function describeFailure(error: ChatGptPlanError): string {
  const parts = [`${error.message} [${error.code}`];
  if (error.status !== undefined) parts[0] += ` status=${error.status}`;
  if (error.requestId !== undefined) parts[0] += ` request_id=${error.requestId}`;
  parts[0] += "]";
  switch (error.recovery) {
    case "manage_usage":
      parts.push("Open ChatGPT Settings → Usage to review the limit. No other billing path was used.");
      break;
    case "sign_in_again":
      parts.push("Run `pnpm chatgpt-plan signin` again.");
      break;
    case "enable_plan_usage":
      parts.push(
        "Run `pnpm chatgpt-plan enable-plan` to opt in, or pay for inference another way yourself; nothing is switched for you.",
      );
      break;
    case "retry_later":
      parts.push("Your sign-in is kept. Try again later.");
      break;
    case "fix_request":
    case "fix_configuration":
    case "stop":
      break;
  }
  return parts.join(" ");
}
