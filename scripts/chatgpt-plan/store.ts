// Protected local storage for the ChatGPT plan flow.
//
//   <root>/host.json                  the host's stable `ext_agent_host_id`
//   <root>/active.json                which saved connection `run` uses
//   <root>/profiles/<hash>.json       one record per issued client ID: identity, tokens, scopes
//   <root>/codex-home/<hash>/         an isolated CODEX_HOME for that connection's app-server
//
// Records are written atomically with owner-only permissions. The root is a per-user directory and
// is never inside the repository. Nothing here is logged.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { PLAN_USAGE_SCOPE } from "./constants.ts";

export type ProfileStatus = "pending" | "active" | "reauth_required" | "signed_out";

/** The credential record of one issued client ID and its verified identity. */
export interface ProfileRecord {
  client_id: string;
  ext_agent_host_id: string;
  status: ProfileStatus;
  issuer?: string;
  subject?: string;
  email?: string;
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scopes: string[];
  /** UTC timestamp at which this app received the latest token response. */
  saved_at?: string;
}

export type PlanUsage =
  /** The user granted the permission to use their ChatGPT plan. */
  | "enabled"
  /** Only the identity was granted. Inference is not allowed. */
  | "identity_only"
  /** There is no usable connection yet. */
  | "not_connected";

export function planUsageOf(record: ProfileRecord | undefined): PlanUsage {
  if (record === undefined || record.status === "pending" || record.subject === undefined) {
    return "not_connected";
  }
  return record.scopes.includes(PLAN_USAGE_SCOPE) ? "enabled" : "identity_only";
}

export function expiresAtMs(record: ProfileRecord): number | undefined {
  if (record.saved_at === undefined || record.expires_in === undefined) return undefined;
  return Date.parse(record.saved_at) + record.expires_in * 1000;
}

const HOST_ID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `override` is `CHATGPT_PLAN_HOME`; without it the root is a per-user directory outside any repository. */
export function defaultRoot(override: string | undefined = process.env.CHATGPT_PLAN_HOME): string {
  return override ?? join(homedir(), ".config", "cloudflare-os", "chatgpt-plan");
}

function profileKey(clientId: string): string {
  // A hash, so an issued client ID from a callback can never shape a path.
  return createHash("sha256").update(clientId).digest("hex").slice(0, 32);
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeAtomic(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(temp, path);
}

export class ChatGptPlanStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private async dir(...parts: string[]): Promise<string> {
    const path = join(this.root, ...parts);
    await mkdir(path, { recursive: true, mode: 0o700 });
    return path;
  }

  /** The host's stable identifier, created once and reused across sign-ins and accounts. */
  async hostId(): Promise<string> {
    const path = join(await this.dir(), "host.json");
    const saved = await readJson<{ ext_agent_host_id?: string }>(path);
    if (saved?.ext_agent_host_id !== undefined && HOST_ID.test(saved.ext_agent_host_id)) {
      return saved.ext_agent_host_id;
    }
    const id = `urn:uuid:${randomUUID()}`;
    await writeAtomic(path, { ext_agent_host_id: id });
    return id;
  }

  async loadProfile(clientId: string): Promise<ProfileRecord | undefined> {
    return readJson<ProfileRecord>(
      join(await this.dir("profiles"), `${profileKey(clientId)}.json`),
    );
  }

  async saveProfile(record: ProfileRecord): Promise<void> {
    await writeAtomic(
      join(await this.dir("profiles"), `${profileKey(record.client_id)}.json`),
      record,
    );
  }

  async listProfiles(): Promise<ProfileRecord[]> {
    const dir = await this.dir("profiles");
    const records: ProfileRecord[] = [];
    for (const name of (await readdir(dir)).toSorted()) {
      if (!name.endsWith(".json")) continue;
      const record = await readJson<ProfileRecord>(join(dir, name));
      if (record !== undefined) records.push(record);
    }
    return records;
  }

  async activeClientId(): Promise<string | undefined> {
    const saved = await readJson<{ client_id?: string }>(join(await this.dir(), "active.json"));
    return saved?.client_id;
  }

  async setActive(clientId: string): Promise<void> {
    await writeAtomic(join(await this.dir(), "active.json"), { client_id: clientId });
  }

  /** An app-server home that belongs to one connection, so no other Codex state is ever read. */
  async codexHome(clientId: string): Promise<string> {
    return this.dir("codex-home", profileKey(clientId));
  }

  /**
   * Serializes work on one connection across processes, so a rotating refresh token is never raced.
   * A lock older than `staleMs` belongs to a process that died and is taken over.
   */
  async withLock<T>(
    clientId: string,
    work: () => Promise<T>,
    options: { staleMs?: number; waitMs?: number } = {},
  ): Promise<T> {
    const lockPath = join(await this.dir("profiles"), `${profileKey(clientId)}.lock`);
    const staleMs = options.staleMs ?? 30_000;
    const deadline = Date.now() + (options.waitMs ?? 20_000);
    for (;;) {
      try {
        const handle = await open(lockPath, "wx", 0o600);
        await handle.close();
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const age = await stat(lockPath).then(
          info => Date.now() - info.mtimeMs,
          () => 0,
        );
        if (age > staleMs) {
          await rm(lockPath, { force: true });
          continue;
        }
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for the credential lock.", { cause: error });
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      return await work();
    } finally {
      await rm(lockPath, { force: true });
    }
  }
}
