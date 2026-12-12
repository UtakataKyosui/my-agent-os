// The app's own Sign in with ChatGPT flow, and sign-out. Signing in always asks for the identity
// scopes and the plan-usage scopes together; what the user actually granted decides whether the
// connection may be used for inference, and the two outcomes are kept apart (see `planUsageOf`).

import { DYNAMIC_CLIENT_ID } from "./constants.ts";
import { ChatGptPlanError } from "./errors.ts";
import { fetchDiscovery, verifyIdToken } from "./id-token.ts";
import {
  buildAuthorizeUrl,
  createPkce,
  exchangeCode,
  interpretCallback,
  randomValue,
  redactAuthorizeUrl,
  revokeRefreshToken,
  startCallbackListener,
  withoutHints,
  type FetchFn,
  type Registration,
} from "./oauth.ts";
import { withBackoff } from "./session.ts";
import { planUsageOf, type ChatGptPlanStore, type PlanUsage, type ProfileRecord } from "./store.ts";

export interface SignInDeps {
  store: ChatGptPlanStore;
  fetchFn: FetchFn;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Opens the system browser. */
  openUrl: (url: string) => Promise<void>;
  log: (line: string) => void;
  callbackPort?: number;
  callbackTimeoutMs?: number;
}

export type SignInTarget =
  /** Register a new connection (a new ChatGPT account or workspace). */
  | { kind: "new" }
  /** Sign in again to a saved connection, by its issued client ID. */
  | { kind: "existing"; clientId: string };

export type SignInResult =
  | { outcome: "denied" }
  | { outcome: "connected"; profile: ProfileRecord; planUsage: PlanUsage };

export async function signIn(
  deps: SignInDeps,
  options: { target: SignInTarget; prompt?: "consent"; printUrlOnly?: boolean },
): Promise<SignInResult> {
  const hostId = await deps.store.hostId();

  let saved: ProfileRecord | undefined;
  let registration: Registration = { kind: "new" };
  if (options.target.kind === "existing") {
    saved = await deps.store.loadProfile(options.target.clientId);
    if (saved === undefined) {
      throw new ChatGptPlanError("unknown_profile", "No saved connection has that client ID.", {
        recovery: "stop",
      });
    }
    registration = {
      kind: "existing",
      clientId: saved.client_id,
      ...(saved.id_token === undefined ? {} : { idTokenHint: saved.id_token }),
      ...(saved.email === undefined ? {} : { loginHint: saved.email }),
    };
  }

  const pkce = createPkce();
  const state = randomValue();
  const nonce = randomValue();
  const listener = await startCallbackListener({
    ...(deps.callbackPort === undefined ? {} : { port: deps.callbackPort }),
    ...(deps.callbackTimeoutMs === undefined ? {} : { timeoutMs: deps.callbackTimeoutMs }),
  });

  let params: Record<string, string>;
  try {
    const url = buildAuthorizeUrl({
      registration,
      hostId,
      redirectUri: listener.redirectUri,
      state,
      nonce,
      codeChallenge: pkce.challenge,
      ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
    });
    if (options.printUrlOnly === true) {
      // A URL printed for the user to open by hand carries no account hints.
      deps.log(`Open this URL in your browser: ${withoutHints(url).toString()}`);
    } else {
      deps.log(`Opening your browser to sign in: ${redactAuthorizeUrl(url)}`);
      await deps.openUrl(url.toString());
    }
    params = await listener.result;
  } finally {
    await listener.close();
  }

  const outcome = interpretCallback(params, {
    state,
    ...(saved === undefined ? {} : { clientId: saved.client_id }),
  });
  if (outcome.type === "denied") return { outcome: "denied" };

  if (saved === undefined) {
    // The issued client ID is kept before the code is exchanged, so a code that expires
    // does not cost the registration.
    saved = {
      client_id: outcome.clientId,
      ext_agent_host_id: hostId,
      status: "pending",
      scopes: [],
    };
    await deps.store.saveProfile(saved);
  }

  const tokens = await exchangeCode({
    fetchFn: deps.fetchFn,
    clientId: outcome.clientId,
    code: outcome.code,
    verifier: pkce.verifier,
    redirectUri: listener.redirectUri,
  });
  if (tokens.idToken === undefined) {
    throw new ChatGptPlanError(
      "invalid_id_token",
      "ChatGPT did not return a verifiable identity. Please try signing in again.",
      { recovery: "sign_in_again" },
    );
  }
  const identity = await verifyIdToken({
    fetchFn: deps.fetchFn,
    discovery: await fetchDiscovery(deps.fetchFn),
    idToken: tokens.idToken,
    audience: outcome.clientId,
    nonce,
    nowMs: deps.now(),
  });
  if (saved.subject !== undefined && identity.subject !== saved.subject) {
    // A different account came back for the selected registration: nothing is replaced.
    throw new ChatGptPlanError(
      "identity_mismatch",
      "The account that signed in is not the one saved for this connection.",
      { recovery: "stop" },
    );
  }

  const profile: ProfileRecord = {
    client_id: outcome.clientId,
    ext_agent_host_id: hostId,
    status: "active",
    issuer: identity.issuer,
    subject: identity.subject,
    ...(identity.email === undefined ? {} : { email: identity.email }),
    id_token: tokens.idToken,
    access_token: tokens.accessToken,
    ...(tokens.refreshToken === undefined ? {} : { refresh_token: tokens.refreshToken }),
    token_type: tokens.tokenType,
    expires_in: tokens.expiresIn,
    scopes: tokens.scopes ?? [],
    saved_at: new Date(deps.now()).toISOString(),
  };
  await deps.store.saveProfile(profile);
  await deps.store.setActive(profile.client_id);
  return { outcome: "connected", profile, planUsage: planUsageOf(profile) };
}

export interface SignOutResult {
  /** True when OpenAI confirmed the renewable session was revoked. */
  revoked: boolean;
}

/**
 * Revokes the renewable session, then clears the tokens either way. The registration mapping and the
 * host ID stay, so a later sign-in reuses the same client.
 */
export async function signOut(deps: SignInDeps, clientId: string): Promise<SignOutResult> {
  const record = await deps.store.loadProfile(clientId);
  if (record === undefined) {
    throw new ChatGptPlanError("unknown_profile", "No saved connection has that client ID.", {
      recovery: "stop",
    });
  }
  let revoked = record.refresh_token === undefined;
  if (record.refresh_token !== undefined) {
    const refreshToken = record.refresh_token;
    try {
      const { revocationEndpoint } = await fetchDiscovery(deps.fetchFn);
      if (revocationEndpoint === undefined) {
        throw new ChatGptPlanError("revocation_unavailable", "The issuer publishes no revocation endpoint.", {
          recovery: "stop",
        });
      }
      await withBackoff(deps, () =>
        revokeRefreshToken({ fetchFn: deps.fetchFn, clientId, refreshToken, revocationEndpoint }),
      );
      revoked = true;
    } catch {
      revoked = false;
    }
  }
  const {
    access_token: _access,
    refresh_token: _refresh,
    id_token: _id,
    ...kept
  } = record;
  await deps.store.saveProfile({ ...kept, status: "signed_out", scopes: [] });
  return { revoked };
}

/** Which saved connection a command applies to: an explicit one, the active one, or a pending one. */
export async function resolveTarget(
  store: ChatGptPlanStore,
  options: { profile?: string; newAccount?: boolean },
): Promise<SignInTarget> {
  if (options.newAccount === true) return { kind: "new" };
  if (options.profile !== undefined) return { kind: "existing", clientId: options.profile };
  const active = await store.activeClientId();
  if (active !== undefined) return { kind: "existing", clientId: active };
  // A registration whose code exchange never finished is reused rather than registering again.
  const pending = (await store.listProfiles()).find(
    record => record.status === "pending" && record.client_id !== DYNAMIC_CLIENT_ID,
  );
  return pending === undefined ? { kind: "new" } : { kind: "existing", clientId: pending.client_id };
}
