// What the launch environment says about which account Claude Code would bill, and where the
// `claude` binary is. Both are read-only: this tool never sets, removes or rewrites an
// authentication variable, because Claude Code's own choice of sign-in method must stay intact.

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";

export interface BillingVariable {
  name: string;
  meaning: string;
}

interface BillingRule {
  name: string;
  meaning: string;
  // Provider switches are on only for a truthy value; the others by being set at all.
  active: (value: string) => boolean;
}

const isSet = (value: string) => value !== "";
const isTruthy = (value: string) => /^(?:1|true|yes|on)$/i.test(value);

const BILLING_RULES: readonly BillingRule[] = [
  {
    name: "ANTHROPIC_API_KEY",
    meaning: "an Anthropic API key (billed per token on a Console account, apart from any subscription)",
    active: isSet,
  },
  {
    name: "ANTHROPIC_AUTH_TOKEN",
    meaning: "a bearer token for the API or a gateway (billed outside a Claude subscription)",
    active: isSet,
  },
  {
    name: "CLAUDE_CODE_OAUTH_TOKEN",
    meaning: "a Claude OAuth token supplied through the environment",
    active: isSet,
  },
  {
    name: "CLAUDE_CODE_USE_BEDROCK",
    meaning: "Amazon Bedrock (billed by your cloud account)",
    active: isTruthy,
  },
  {
    name: "CLAUDE_CODE_USE_VERTEX",
    meaning: "Google Cloud's Agent Platform (billed by your cloud account)",
    active: isTruthy,
  },
  {
    name: "CLAUDE_CODE_USE_FOUNDRY",
    meaning: "Microsoft Foundry (billed by your cloud account)",
    active: isTruthy,
  },
  {
    name: "ANTHROPIC_BASE_URL",
    meaning: "a non-default API endpoint",
    active: isSet,
  },
];

/**
 * The variables in `env` that make Claude Code bill something other than a plain subscription
 * sign-in. Only names and fixed descriptions leave this function; a value is never copied.
 */
export function detectBillingVariables(env: NodeJS.ProcessEnv): BillingVariable[] {
  return BILLING_RULES
    .filter(rule => rule.active(env[rule.name] ?? ""))
    .map(({ name, meaning }) => ({ name, meaning }));
}

/**
 * Finds `claude` on `env`'s PATH, the way a shell would, or null. `explicit` skips the search
 * (the caller named the binary) but is still checked to be an executable file.
 */
export function resolveClaudeBinary(
  env: NodeJS.ProcessEnv,
  explicit?: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (explicit !== undefined) return isExecutableFile(explicit, platform) ? resolve(explicit) : null;
  const names = platform === "win32" ? ["claude.exe"] : ["claude"];
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (directory === "") continue;
    for (const name of names) {
      // Keep the preview and launch on the same executable even when --cwd changes.
      const candidate = resolve(directory, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
