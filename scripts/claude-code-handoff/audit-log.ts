// An optional JSON Lines record of what the launcher did. It holds events and measurements only:
// never the request text, an environment value, or anything Claude Code printed (which this
// process does not read, because the child inherits the terminal).

import { appendFileSync, closeSync, openSync } from "node:fs";

export type AuditFields = Record<string, string | number | boolean | string[] | null>;

export interface AuditLog {
  record(event: string, fields?: AuditFields): void;
}

/** A log that discards everything, used when the caller did not ask for a file. */
export const NO_AUDIT_LOG: AuditLog = { record() {} };

/**
 * Appends one JSON object per event to `path`, creating it readable by its owner only.
 * `now` is a parameter so tests can pin the timestamp.
 */
export function fileAuditLog(path: string, now: () => Date = () => new Date()): AuditLog {
  closeSync(openSync(path, "a", 0o600));
  return {
    record(event, fields = {}) {
      appendFileSync(path, `${JSON.stringify({ at: now().toISOString(), event, ...fields })}\n`);
    },
  };
}
