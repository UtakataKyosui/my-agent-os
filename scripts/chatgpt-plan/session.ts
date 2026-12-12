// Access-token lifecycle for one saved connection: renew before expiry, serialize renewals, and turn
// every failure into a documented recovery without ever touching another billing path.

import { REFRESH_SKEW_MS } from "./constants.ts";
import { ChatGptPlanError } from "./errors.ts";
import { refreshTokens, type FetchFn } from "./oauth.ts";
import {
  expiresAtMs,
  planUsageOf,
  type ChatGptPlanStore,
  type ProfileRecord,
} from "./store.ts";

export interface SessionDeps {
  store: ChatGptPlanStore;
  fetchFn: FetchFn;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** Retries a temporary failure with exponential backoff, a bounded number of times. */
export async function withBackoff<T>(
  deps: Pick<SessionDeps, "sleep">,
  work: () => Promise<T>,
  options: { attempts?: number; baseMs?: number } = {},
): Promise<T> {
  const attempts = options.attempts ?? 3;
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      const retryable = error instanceof ChatGptPlanError && error.recovery === "retry_later";
      if (!retryable || attempt >= attempts) throw error;
      await deps.sleep((options.baseMs ?? 500) * 2 ** (attempt - 1));
    }
  }
}

function needsRefresh(record: ProfileRecord, nowMs: number): boolean {
  const expiry = expiresAtMs(record);
  return expiry === undefined || expiry - nowMs <= REFRESH_SKEW_MS;
}

export class PlanSession {
  readonly clientId: string;
  private readonly deps: SessionDeps;

  constructor(deps: SessionDeps, clientId: string) {
    this.deps = deps;
    this.clientId = clientId;
  }

  /**
   * The access token to send. `rejected` is a token the service just refused: it is renewed even if
   * its clock says it is still valid, unless another process already replaced it.
   *
   * Plan usage is checked first, so an identity-only connection never reaches the token endpoint
   * and can never produce a token that gets used for inference.
   */
  async accessToken(options: { rejected?: string } = {}): Promise<string> {
    const record = await this.deps.store.loadProfile(this.clientId);
    this.assertUsable(record);
    const current = record as ProfileRecord;
    if (!this.mustRenew(current, options.rejected)) return current.access_token as string;

    return this.deps.store.withLock(this.clientId, async () => {
      // Another process may have renewed while this one waited for the lock.
      const latest = await this.deps.store.loadProfile(this.clientId);
      this.assertUsable(latest);
      const fresh = latest as ProfileRecord;
      if (!this.mustRenew(fresh, options.rejected)) return fresh.access_token as string;
      return this.renew(fresh);
    });
  }

  private mustRenew(record: ProfileRecord, rejected: string | undefined): boolean {
    return record.access_token === rejected || needsRefresh(record, this.deps.now());
  }

  private assertUsable(record: ProfileRecord | undefined): void {
    if (record === undefined || record.status === "pending" || record.status === "signed_out") {
      throw new ChatGptPlanError("not_signed_in", "No ChatGPT connection is saved for this account.", {
        recovery: "sign_in_again",
      });
    }
    if (record.status === "reauth_required") {
      throw new ChatGptPlanError(
        "reauth_required",
        "The saved sign-in can no longer be renewed.",
        { recovery: "sign_in_again" },
      );
    }
    if (planUsageOf(record) !== "enabled") {
      throw new ChatGptPlanError(
        "plan_usage_not_enabled",
        "Sign-in succeeded, but ChatGPT plan usage was not granted. Identity alone does not allow inference.",
        { recovery: "enable_plan_usage" },
      );
    }
    if (record.access_token === undefined || record.refresh_token === undefined) {
      throw new ChatGptPlanError("reauth_required", "The saved credentials are incomplete.", {
        recovery: "sign_in_again",
      });
    }
  }

  private async renew(record: ProfileRecord): Promise<string> {
    let tokens;
    try {
      tokens = await withBackoff(this.deps, () =>
        refreshTokens({
          fetchFn: this.deps.fetchFn,
          clientId: record.client_id,
          refreshToken: record.refresh_token as string,
        }),
      );
    } catch (error) {
      if (error instanceof ChatGptPlanError && error.recovery === "sign_in_again") {
        // An unusable refresh token: drop the tokens, keep the registration and the ID-token hint.
        const { access_token: _access, refresh_token: _refresh, ...kept } = record;
        await this.deps.store.saveProfile({ ...kept, status: "reauth_required" });
        throw new ChatGptPlanError(
          "reauth_required",
          "The saved sign-in can no longer be renewed.",
          {
            recovery: "sign_in_again",
            ...(error.status === undefined ? {} : { status: error.status }),
            ...(error.requestId === undefined ? {} : { requestId: error.requestId }),
          },
        );
      }
      // invalid_client, a network failure or a 5xx: the credentials stay as they are.
      throw error;
    }

    // The access token, its expiry, the granted scopes and the rotating refresh token are replaced together.
    const next: ProfileRecord = {
      ...record,
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken ?? record.refresh_token,
      token_type: tokens.tokenType,
      expires_in: tokens.expiresIn,
      scopes: tokens.scopes ?? record.scopes,
      saved_at: new Date(this.deps.now()).toISOString(),
    };
    await this.deps.store.saveProfile(next);
    this.assertUsable(next);
    return tokens.accessToken;
  }
}
