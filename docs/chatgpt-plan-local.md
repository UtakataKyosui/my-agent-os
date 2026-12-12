# Running prompts through your own ChatGPT plan (local only)

`pnpm chatgpt-plan` lets a ChatGPT Plus or Pro user run prompts on their own machine against their own
ChatGPT plan, through the official Codex app-server. It follows OpenAI's open-source
[ChatGPT plan usage](https://developers.openai.com/siwc/token-sharing-open-source/) and
[Codex app-server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)
documentation. The code is in `scripts/chatgpt-plan/`.

## Boundaries

- **Local only.** The only listener is the sign-in callback on `127.0.0.1`. Nothing under `packages/`,
  no Worker config and no release file references this module, and `isolation.test.ts` fails if one
  does. A hosted deployment is **not** supported: OpenAI has to confirm its terms and approve the
  use first, and the module being open source is not a reason to enable it.
- **The app's own sign-in.** Credentials come from this app's Sign in with ChatGPT flow, never from an
  existing Codex login. Codex's `auth.json` and the default Codex home are never read, and the
  child process gets an isolated `CODEX_HOME`.
- **No other billing path.** `OPENAI_API_KEY`, `CODEX_API_KEY` and any other credential in your
  environment are not passed to Codex. A failure stops the request; it is never retried with an API key.
- **Identity and inference are separate grants.** Signing in always asks for both. If you allow only
  the identity, the connection is saved as `identity_only`, never reaches the token endpoint for
  inference, and `run` refuses with `plan_usage_not_enabled`.

## Use

```sh
pnpm chatgpt-plan signin            # opens your browser; --no-open prints the URL instead
pnpm chatgpt-plan status            # identity and whether plan usage is granted (never tokens)
pnpm chatgpt-plan models            # the account's model catalog
pnpm chatgpt-plan run "<prompt>"    # --model <slug>, --thread <id>, --profile <client_id>
pnpm chatgpt-plan verify            # one fixed prompt, end to end
pnpm chatgpt-plan enable-plan       # ask again for plan usage after an earlier decline
pnpm chatgpt-plan signout           # revoke the session and clear the local tokens
```

`--new-account` registers another ChatGPT account or workspace; `--profile` picks a saved one.
`codex` must be on `PATH`, or `CHATGPT_PLAN_CODEX_BIN` must name it.

Exit codes: `0` success, `1` failure, `2` usage error, `3` usage limit reached, `4` sign-in or
plan-usage permission needed.

## How it works

1. `signin` creates a PKCE verifier, `state` and `nonce`, starts the loopback listener
   (`http://127.0.0.1:1455/auth/callback`, or a free port) and opens the authorization URL. The first
   sign-in registers a client (`dynamic_agent_client`, `agent_name_hint=cloudflare-os`) and sends
   the host's `ext_agent_host_id`; later sign-ins reuse the issued `client_id`.
2. The callback is checked for `state` and a client ID. A decline (`access_denied`) saves nothing and
   exchanges nothing.
3. The code is exchanged with PKCE for tokens. The ID token's signature (RS256 or ES256, against the
   issuer's JWKS), issuer, audience, expiry and nonce are verified before the identity is trusted.
4. `run` renews the access token if it is within five minutes of expiry, starts
   `codex app-server` with the documented `openai_chatgpt_plan` provider and the token as
   `ACCESS_TOKEN`, then drives `initialize`, `thread/start` (or `thread/resume`) and `turn/start`.
   Threads run with `approvalPolicy: never` and a read-only sandbox, and any request the server makes
   of the runner is refused. Only a `turn/completed` with status `completed` is success.
5. If the token is refused mid-run, it is renewed once, app-server is restarted with it and the
   thread is resumed. Any other failure is reported as it is.

## Stored data

Under `$CHATGPT_PLAN_HOME`, default `~/.config/cloudflare-os/chatgpt-plan` (outside any repository,
directories `0700`, files `0600`, written atomically):

| Path | Contents |
|---|---|
| `host.json` | the host's `urn:uuid:` `ext_agent_host_id`, created once |
| `active.json` | which connection `run` uses |
| `profiles/<hash>.json` | one connection: identity, tokens, granted scopes, status |
| `codex-home/<hash>/` | that connection's isolated `CODEX_HOME` |

Each connection is separate, and a refresh runs under a per-connection lock so a rotating refresh
token is never raced. Tokens are not logged, not printed by `status`, and not part of any job hand-off.
Authorization URLs are logged with `id_token_hint` and `login_hint` masked.

## Failures

| Situation | Behavior |
|---|---|
| Consent declined | exit `1`; nothing saved, no code exchanged |
| Identity only | saved as `identity_only`; `run` stops with `plan_usage_not_enabled` (exit `4`); `enable-plan` asks again |
| Access token expired | renewed before use, once more if the service refuses it |
| Refresh token revoked or expired | tokens dropped, connection marked `reauth_required` (exit `4`) |
| Usage limit reached | stops with a pointer to ChatGPT Settings → Usage (exit `3`) |
| Network error, 5xx, 429 | bounded exponential backoff; credentials are kept |
| Unsupported capability, bad request | reported; the same request is not resent |

## Environment

| Variable | Use |
|---|---|
| `CHATGPT_PLAN_HOME` | storage root |
| `CHATGPT_PLAN_CODEX_BIN` | the `codex` executable |

Both are read only by a person running the command; no cached task depends on them, so they are
listed as `external` in `scripts/env-passthrough.test.ts`.

## Checks

```sh
node --test 'scripts/chatgpt-plan/*.test.ts' scripts/env-passthrough.test.ts
pnpm types:scripts
```

The tests use a fake OpenAI server and a fake app-server script. They never contact OpenAI, never use a
real credential and never start the real `codex`. A real sign-in, a real completed request and a real
limit or revocation can only be observed by running `pnpm chatgpt-plan signin` and
`pnpm chatgpt-plan verify` with your own account.
