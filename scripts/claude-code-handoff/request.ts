// Validation of the request text that is handed to Claude Code.
//
// The text is typed into the user's own Claude Code session as its first prompt, so it must be
// something the user can fully read in the preview and that carries no credentials. Anything that
// could make the preview differ from what is delivered is refused rather than rewritten.

/** Largest request, in bytes of UTF-8. It travels as one argv entry, which the OS caps. */
export const MAX_REQUEST_BYTES = 64 * 1024;

export type RefusalReason = string;

export type RequestCheck = { ok: true; text: string } | { ok: false; reasons: RefusalReason[] };

// Each entry names a kind of credential. Only the name is ever reported: echoing the match would
// put the credential into a log or a terminal scrollback.
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [name: string, pattern: RegExp]> = [
  ["Anthropic API key or session key (sk-ant-...)", /sk-ant-[A-Za-z0-9_-]{4,}/],
  ["OpenAI-style secret key (sk-...)", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ["Bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i],
  ["JSON Web Token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["AWS access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ["Slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["OAuth credential JSON (accessToken / refreshToken)", /"(?:access|refresh)Token"\s*:\s*"/i],
  ["session cookie value", /\bsessionKey\s*[=:]\s*\S{8,}/i],
  [
    "secret assignment (NAME=value)",
    /\b[A-Z0-9_]*(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN|ACCESS_TOKEN|SECRET|PASSWORD)[A-Z0-9_]*\s*[=:]\s*["']?(?![$<{%])\S{8,}/,
  ],
];

// Characters that can hide or reorder text in a terminal. `\t` and `\n` are the only controls
// allowed; a lone `\r` can overwrite what the preview just printed.
const HIDDEN_CHARACTERS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/u;

// Claude Code reads these as something other than a prompt when they open the first line: an option,
// a slash command (`/login`, `/logout` and `/model` would change the user's authentication),
// a shell escape, or a memory note.
const COMMAND_PREFIXES = ["-", "/", "!", "#"];

/**
 * Checks `raw` and returns the exact text to preview and deliver, or every reason it is refused.
 * Line endings are normalised and surrounding whitespace is trimmed; nothing else is changed.
 */
export function checkRequest(raw: string): RequestCheck {
  const reasons: RefusalReason[] = [];

  if (!raw.isWellFormed()) reasons.push("the text is not valid Unicode");
  const text = raw.replaceAll("\r\n", "\n").trim();

  if (text === "") reasons.push("the request is empty");
  if (Buffer.byteLength(text, "utf8") > MAX_REQUEST_BYTES) {
    reasons.push(`the request is larger than ${MAX_REQUEST_BYTES / 1024} KiB`);
  }
  if (HIDDEN_CHARACTERS.test(text)) {
    reasons.push("the text contains control or invisible characters, so the preview could not show it faithfully");
  }
  if (text !== "" && COMMAND_PREFIXES.includes(text[0])) {
    reasons.push(
      `the request starts with "${text[0]}", which Claude Code would read as an option, slash command, shell escape or memory note; begin with a word instead`);
  }
  for (const [name, pattern] of CREDENTIAL_PATTERNS) {
    if (pattern.test(text)) reasons.push(`the text looks like it contains a credential: ${name}`);
  }

  return reasons.length === 0 ? { ok: true, text } : { ok: false, reasons };
}

// Files whose purpose is to hold credentials. A request file is read only when the user names it,
// and these are refused by name before it is opened.
const CREDENTIAL_FILE_NAMES = new Set([
  ".credentials.json",
  "credentials.json",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".env",
  "id_rsa",
  "id_ecdsa",
  "id_ed25519",
]);

/** True when `fileName` (a base name) is a well-known credential store. */
export function isCredentialFileName(fileName: string): boolean {
  return CREDENTIAL_FILE_NAMES.has(fileName) || fileName.startsWith(".env.");
}
