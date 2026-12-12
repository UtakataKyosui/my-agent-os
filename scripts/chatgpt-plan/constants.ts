// Fixed values of the Sign in with ChatGPT (SIWC) "ChatGPT plan usage" flow for open-source clients
// that run locally. Nothing here is configurable on purpose: the endpoints, the resource and the
// scope set are what OpenAI's token-sharing documentation prescribes.
// https://developers.openai.com/siwc/token-sharing-open-source/

/**
 * The app's actual name. Sent as `agent_name_hint` on the first registration and as Codex
 * app-server's `clientInfo.name`, which OpenAI asks to be the same string.
 */
export const APP_NAME = "cloudflare-os";
export const APP_TITLE = "Cloudflare OS";
export const APP_VERSION = "1.0.0";

export const ISSUER = "https://auth.openai.com";
export const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
export const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
export const OPENID_CONFIGURATION_URL = `${ISSUER}/.well-known/openid-configuration`;

/** The audience of the access token, and the base URL of the Responses API it is valid for. */
export const RESOURCE = "https://api.openai.com/v1";

/** The first-time registration entrypoint. It is never saved or used for a token exchange. */
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";

export const IDENTITY_SCOPES = ["openid", "profile", "email"] as const;
/** The permission to use the user's ChatGPT plan. Without it only the identity was granted. */
export const PLAN_USAGE_SCOPE = "chatgpt.tokens.use.direct";
export const PLAN_SCOPES = ["offline_access", "resource.invoke", PLAN_USAGE_SCOPE] as const;

/** Preferred loopback port. Only the port may differ between sign-ins. */
export const CALLBACK_PORT = 1455;
export const CALLBACK_PATH = "/auth/callback";

/** Renew this long before the one-hour access token expires. */
export const REFRESH_SKEW_MS = 5 * 60_000;

/**
 * The `codex app-server` flags OpenAI documents for a Responses provider that sends an OAuth access
 * token read from `ACCESS_TOKEN`. `requires_openai_auth=false` keeps Codex from looking for its own
 * sign-in, and `supports_websockets=false` selects the HTTP/SSE transport this flow supports.
 */
export const APP_SERVER_ARGS: readonly string[] = [
  "app-server",
  "--listen",
  "stdio://",
  "-c",
  'model_provider="openai_chatgpt_plan"',
  "-c",
  'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
  "-c",
  `model_providers.openai_chatgpt_plan.base_url="${RESOURCE}"`,
  "-c",
  'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
  "-c",
  'model_providers.openai_chatgpt_plan.wire_api="responses"',
  "-c",
  "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
  "-c",
  "model_providers.openai_chatgpt_plan.supports_websockets=false",
];
