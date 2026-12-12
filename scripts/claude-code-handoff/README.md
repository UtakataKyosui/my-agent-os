# Claude Code handoff

Opens the official Claude Code on your own machine with one request that you have read and
confirmed. You sign in to Claude Code yourself, inside Claude Code. This tool does not take part in
sign-in and handles no Claude.ai credentials.

```sh
node scripts/claude-code-handoff/cli.ts --message "Summarise the open TODOs in this repo"
node scripts/claude-code-handoff/cli.ts --file request.md --cwd ~/work/project
node scripts/claude-code-handoff/cli.ts --message "..." --dry-run     # preview only
```

It needs Node (the repo's version) and the official `claude` binary on `PATH`
([install guide](https://code.claude.com/docs/en/setup)). No package is installed.

## What happens

1. The request is checked (see [Refusals](#refusals)).
2. The preview shows the `claude` path and version, the directory, a short hash, the exact request
   text, and which billing-related environment variables are set (names only).
3. You type `yes`. Anything else, end of input or Ctrl-C cancels, and `claude` is never started.
   There is no flag that skips this step, and it requires a terminal on both stdin and stdout.
4. `claude "<request>"` runs with your terminal. Claude Code's own sign-in, trust and permission
   prompts, and usage-limit messages are what you see.

The only argument passed to `claude` is the request. The launcher adds no option (not `-p`/`--print`,
`--bare`, `--settings`, a permission mode, or an account switch), keeps the working directory you
chose, and leaves the environment exactly as it was.

## How it keeps to the policy

| Requirement | How |
|---|---|
| Unmodified official CLI, user signs in themselves | Runs the `claude` binary as installed, with the terminal inherited. It never calls `claude auth ...`, reads a credential store, or prompts for a login. The preview shows the path and `--version` so you can see what runs. |
| No built-in sign-in method is restricted | No option is added and no environment variable is removed or set. If `ANTHROPIC_API_KEY` or a cloud-provider switch is in your shell, Claude Code still honours it (and asks before using an API key). |
| Only the confirmed request is handed over, with no credentials | The text is read once; the previewed bytes are the delivered bytes. Requests that look like they contain a credential are refused by kind, without echoing the match. Known credential files (`.credentials.json`, `.env`, `.netrc`, ...) are never read as a request file. |
| No silent change of what is billed | The launcher never sets billing variables. If any are present it lists their names and what they mean before you confirm. |
| No credentials in logs | Nothing Claude Code prints passes through this process. The optional `--log-file` records event names, exit status, a hash and the billing variable *names*; never the request text or a value. The file is created `0600`. |
| No retry | One launch per run. A failure is reported and the process ends. |

### Refusals

A request is refused (exit 2) when it is empty or over 64 KiB; contains a credential-like value
(Anthropic/OpenAI-style keys, bearer tokens, JWTs, AWS/GitHub/Slack tokens, private-key blocks,
credential JSON, session cookies, `NAME=secret` assignments); contains control or invisible
characters (ANSI escapes, NUL, bidirectional overrides, zero-width and tag characters) that would
let the preview differ from what is delivered; or opens with `-`, `/`, `!` or `#`, which Claude Code
would read as an option, slash command (`/login` and `/logout` change authentication), shell escape
or memory note. Start with a word instead.

The request travels as an argument, so other users of the machine can see it in `ps` while Claude
Code runs. Do not put anything confidential in it.

## When something goes wrong

| Situation | What happens |
|---|---|
| Not signed in, sign-in expired | Claude Code shows its own login prompt. If it exits, the launcher reports the status and points to `/login`. |
| Usage limit reached | Claude Code reports it and exits or waits. The launcher does not switch to another account, API key or provider. |
| `claude` missing or silent on `--version` | Exit 4, with the install link. |
| Cancelled at the prompt | Exit 3. |
| Ctrl-C while Claude Code runs | Goes to Claude Code only (it shares the terminal). |
| `SIGTERM`/`SIGHUP` to the launcher | Forwarded to Claude Code, then `SIGKILL` after 5 s; exit `128+n`. |

Exit status is Claude Code's own when it ran; otherwise 2 refused, 3 cancelled, 4 `claude`
unavailable, 5 could not start.

## Subscription use versus API use

This tool is only for a person using their own Claude Code, normally with their own Claude
subscription. A program that calls Claude by itself (an automated app, the Agent SDK) is a
different path: it must use a Console API key or a supported cloud provider's credentials, is billed
per use and separately from any subscription, and must not offer Claude.ai login or use subscription
credentials on behalf of users. That path is not part of this tool.

## Offering this to other people (not covered)

Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance)
(checked 2026-12-12) says that preinstalling or running Claude Code inside a product or hosted
sandbox needs the Commercial Terms of Service, an unmodified binary with no authentication method
removed, and that each end user authenticates with their own credentials; paying for, reselling or
intermediating usage on their behalf is not allowed, and developers may not collect, store or relay
Claude.ai credentials or session tokens. This script runs only on the machine of the person who
uses it. Hosting it as a service, or running it for someone else, stays out of scope until those
conditions are confirmed for that deployment.

## Tests

```sh
node --test scripts/claude-code-handoff/
```

The suite uses a fake `claude` (`testdata/fake-claude.cjs`) copied to a temporary directory and put
alone on `PATH`; it never contacts a service or reads a credential. It checks the exact arguments
and environment, cancellation and signal handling, refusals, failure status, and that a planted
credential value appears in no output or log. `scripts/**/*.test.ts` already covers this directory,
so no manifest change is needed.
