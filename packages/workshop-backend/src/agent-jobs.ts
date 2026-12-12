// Agent jobs: what a role's job may do, and the decisions that keep a job inside it.
//
// A job's authority is never read from the chat, the prompt or the role the client names. It is
// the intersection of three things the server holds: the role's definition below, the grants an
// approver read and approved (JobRecord), and the connections as they are now (a removed
// connection revokes its job). Every decision here fails closed: a missing, unreadable, expired or
// revoked job has no access, and a call it cannot judge is refused.
//
// The functions are pure so the kernel can apply them at each chokepoint (see OverseerImpl) and
// the tests can drive them without a workspace.

import {
  MAX_JOB_GRANTS, MAX_JOB_GRANT_RULES, MAX_JOB_GRANT_TOOLS, MAX_JOB_RULE_VALUES,
  type JobArtifactRef, type JobDefinition, type JobGrant, type JobProposal, type JobProposalRequest,
  type JobResourceRule, type JobRoleId, type JobSkillStatus, type JobState,
} from "@gadgets/workshop-shared/api";
import type { JobOperation } from "@gadgets/workshop-shared/gatekeeper";
import { canonicalJson } from "./canonical-json";
import type { JobRecord } from "./storage-schema/overseer-storage";

/** How long an approval lasts. */
export const JOB_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/** The vendors whose connections speak MCP, the only ones a job may be granted. */
const MCP_VENDOR_IDS: ReadonlySet<string> = new Set(["mcp", "mcp_portal"]);

/** Whether `vendorId` is an MCP connection, the only kind a job grant may name. */
export function isJobConnectionVendor(vendorId: string | undefined): boolean {
  return vendorId !== undefined && MCP_VENDOR_IDS.has(vendorId);
}

const GITHUB_READ = {
  server: "GitHub",
  maxAccess: "read",
  operations: "Read issues, pull requests, diffs and repository contents.",
  targets: "The issues, pull requests and repositories the job concerns.",
} as const;

const NOTION_READ = {
  server: "Notion",
  maxAccess: "read",
  operations: "Search and read pages.",
  targets: "Pages that hold the job's requirements, specification or acceptance criteria.",
} as const;

const JOB_DEFINITIONS: Record<JobRoleId, JobDefinition> = {
  requirements: {
    role: "requirements",
    jobKind: "requirements-brief",
    title: "Requirements (要件定義)",
    summary: "Turns a problem into requirements that can be implemented, and answers for what " +
        "must be satisfied.",
    inputGuide: "Describe the problem, who it affects, and the issues, pages or repositories " +
        "that hold the background.",
    steps: [
      "Collect the problem and its grounds from the sources the job may read.",
      "State the assumptions and what is still undecided.",
      "Write the acceptance criteria, each one checkable.",
      "Hand over the brief with its grounds.",
    ],
    skills: [
      {id: "issue-triage", purpose: "Sort the related issues and pull requests."},
      {id: "repo-research", purpose: "Find what the repository already does."},
      {id: "acceptance-criteria", purpose: "Write criteria that can be checked."},
    ],
    servers: [GITHUB_READ, NOTION_READ],
    codeChange: false,
    workTargets: "None: this job writes no code and changes nothing outside this chat.",
    deliverables: ["Grounds", "Assumptions", "Open questions", "Acceptance criteria"],
  },
  implementation: {
    role: "implementation",
    jobKind: "implement-approved-requirements",
    title: "Implementation (実装)",
    summary: "Applies approved requirements to the code, and answers for how the change is made.",
    inputGuide: "Name the approved requirements, the files or areas the change may touch, and how " +
        "to verify it.",
    steps: [
      "Read the approved requirements and the code they concern.",
      "Plan the change within the approved scope.",
      "Make the change and run the checks.",
      "Hand over the diff with the verification results.",
    ],
    skills: [
      {id: "implementation", purpose: "Make the change in the approved scope."},
      {id: "test-coverage", purpose: "Cover the change with tests."},
      {id: "repo-conventions", purpose: "Follow the repository's conventions."},
    ],
    servers: [GITHUB_READ, {
      ...NOTION_READ,
      targets: "Approved specification pages.",
    }],
    codeChange: true,
    workTargets: "The workspace's code, within the scope the requirements approve. Nothing is " +
        "committed or pushed to an outside service by this job.",
    deliverables: ["Diff within the approved scope", "Verification results"],
  },
  review: {
    role: "review",
    jobKind: "review-diff",
    title: "Review (レビュー)",
    summary: "Checks a change independently and answers for whether it meets the conditions.",
    inputGuide: "Point to the diff or pull request to review and the requirements it must meet.",
    steps: [
      "Read the diff and the criteria it must meet.",
      "Check it against each criterion and the tests.",
      "Rate each finding by severity with its evidence.",
      "Hand over the findings and the verdict.",
    ],
    skills: [
      {id: "diff-review", purpose: "Read the diff critically."},
      {id: "test-coverage", purpose: "Judge whether the tests cover the change."},
    ],
    servers: [GITHUB_READ, {
      ...NOTION_READ,
      targets: "Pages that hold the acceptance criteria and the specification.",
    }],
    codeChange: false,
    workTargets: "None: this job edits no code and posts nothing.",
    deliverables: ["Findings with severity", "Verification evidence", "Acceptance verdict"],
  },
  design: {
    role: "design",
    jobKind: "design-screens",
    title: "Design (デザイナー)",
    summary: "Turns requirements into screens and interactions, and answers for how they are " +
        "presented to users.",
    inputGuide: "Name the requirements, the screens to design, and the design document or canvas " +
        "the job may work on.",
    steps: [
      "Read the requirements and the existing screens.",
      "Lay out the screens and their states.",
      "Define the interactions and their accessibility.",
      "Hand over the screens, states, interactions and accessibility notes.",
    ],
    skills: [
      {id: "product-design", purpose: "Lay out the screens."},
      {id: "interaction-design", purpose: "Define states and interactions."},
      {id: "accessibility-review", purpose: "Check accessibility."},
    ],
    servers: [{
      server: "Pencil",
      maxAccess: "write",
      operations: "Read design documents and canvases. Creating or updating a draft needs a " +
          "write grant that names the tools and the document, and every write is approved " +
          "again one by one.",
      targets: "The design documents or canvases the approver names. Nothing is published, " +
          "shared or released.",
    }, NOTION_READ, {
      ...GITHUB_READ,
      operations: "Read issues and repository contents.",
      targets: "The issues and repositories the design concerns.",
    }],
    codeChange: false,
    workTargets: "None: this job changes no code.",
    deliverables: ["Screen structure", "States", "Interactions", "Accessibility notes"],
  },
};

/** The four definitions, in a role order the UI shows them in. */
export function listJobDefinitions(): JobDefinition[] {
  return (Object.keys(JOB_DEFINITIONS) as JobRoleId[]).map(role => jobDefinition(role));
}

/** One role's definition, as a copy callers may keep. Throws for a role this server lacks. */
export function jobDefinition(role: JobRoleId): JobDefinition {
  let definition = Object.hasOwn(JOB_DEFINITIONS, role) ? JOB_DEFINITIONS[role] : undefined;
  if (!definition) throw new Error(`Unknown job role: ${String(role)}.`);
  return structuredClone(definition);
}

/** What `resolveJobGrants()` needs to know of the workspace's connections. */
export type JobConnectionInfo = {title: string, vendorId?: string};

function requireStrings(what: string, values: unknown, max: number): string[] {
  if (!Array.isArray(values) || values.length === 0 || values.length > max ||
      values.some(value => typeof value !== "string" || value.trim() === "" || value.length > 512)) {
    throw new Error(`${what} must be 1 to ${max} non-empty strings.`);
  }
  let trimmed = values.map((value: string) => value.trim());
  if (new Set(trimmed).size !== trimmed.length) throw new Error(`${what} must not repeat a value.`);
  return trimmed;
}

/**
 * Resolves a client's grants against the role's definition and the workspace's connections, or
 * throws the reason one is refused. What comes back is what an approver is shown, so nothing in it
 * is taken from the request unchecked.
 */
export function resolveJobGrants(
    definition: JobDefinition, request: JobProposalRequest,
    connection: (id: number) => JobConnectionInfo | undefined): JobGrant[] {
  if (request.grants.length > MAX_JOB_GRANTS) {
    throw new Error(`A job can be granted at most ${MAX_JOB_GRANTS} connections.`);
  }
  let seen = new Set<number>();
  return request.grants.map(grant => {
    let server = definition.servers.find(candidate => candidate.server === grant.server);
    if (!server) {
      throw new Error(`The ${definition.role} job has no "${grant.server}" service, so it is ` +
          `refused.`);
    }
    if (grant.access !== "read" && grant.access !== "write") {
      throw new Error(`"${grant.access}" is not an access a grant can give.`);
    }
    if (grant.access === "write" && server.maxAccess !== "write") {
      throw new Error(`The ${definition.role} job may only read through "${grant.server}", so a ` +
          `write grant is refused.`);
    }
    let info = connection(grant.connectionId);
    if (!info) throw new Error(`Connection ${grant.connectionId} does not exist.`);
    if (!isJobConnectionVendor(info.vendorId)) {
      throw new Error(`Connection ${grant.connectionId} is not an MCP connection. Only MCP ` +
          `connections can be granted to a job.`);
    }
    if (seen.has(grant.connectionId)) {
      throw new Error(`Connection ${grant.connectionId} is granted twice.`);
    }
    seen.add(grant.connectionId);

    let tools = grant.tools === undefined
        ? undefined : requireStrings("A grant's tools", grant.tools, MAX_JOB_GRANT_TOOLS);
    let resources: JobResourceRule[] | undefined;
    if (grant.resources !== undefined) {
      if (grant.resources.length > MAX_JOB_GRANT_RULES) {
        throw new Error(`A grant can carry at most ${MAX_JOB_GRANT_RULES} resource rules.`);
      }
      resources = grant.resources.map(rule => {
        if (typeof rule.argument !== "string" || rule.argument.trim() === "") {
          throw new Error("A resource rule must name an argument.");
        }
        return {
          argument: rule.argument.trim(),
          values: requireStrings(`The values of "${rule.argument}"`, rule.values,
                                 MAX_JOB_RULE_VALUES),
        };
      });
    }
    if (grant.access === "write" && (tools === undefined || !resources?.length)) {
      throw new Error(`A write grant for "${grant.server}" must name the tools it allows and at ` +
          `least one resource rule that pins its target.`);
    }
    return {
      server: grant.server,
      connectionId: grant.connectionId,
      access: grant.access,
      ...(tools ? {tools} : {}),
      ...(resources?.length ? {resources} : {}),
      connectionTitle: info.title,
    };
  });
}

/** The fingerprint of what an approval covers. */
export async function jobDigest(
    content: {role: JobRoleId, definition: JobDefinition, grants: JobGrant[],
              handoff?: JobArtifactRef}): Promise<string> {
  let bytes = new TextEncoder().encode(canonicalJson(content));
  let hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Where the job stands at `now`. */
export function jobState(job: JobRecord, now: Date): JobState {
  if (job.revokedAt) return "revoked";
  if (!job.approval) return "proposed";
  return now.getTime() >= job.approval.expiresAt.getTime() ? "expired" : "approved";
}

/** Why the job cannot be approved, empty when it can. Skills that do not resolve stop it. */
export function jobBlockers(skills: JobSkillStatus[]): string[] {
  return skills.filter(skill => !skill.resolved).map(skill =>
      `The standard skill "${skill.id}" is not available in this workspace.`);
}

/** The job as a client sees it. */
export function describeJob(job: JobRecord, skills: JobSkillStatus[], now: Date): JobProposal {
  return {
    jobId: job.id,
    role: job.role,
    state: jobState(job, now),
    definition: job.definition,
    grants: job.grants,
    skills,
    ...(job.handoff ? {handoff: job.handoff} : {}),
    blockers: jobBlockers(skills),
    digest: job.digest,
    ...(job.approval ? {approvedAt: job.approval.at, expiresAt: job.approval.expiresAt} : {}),
    ...(job.chatId !== undefined ? {chatId: job.chatId} : {}),
  };
}

// What a job chat does when its job cannot be read, so nothing grants it anything.
const UNREADABLE = "This chat's job cannot be read, so it has no access to any connection.";

/**
 * Why `job` gives no access through connection `gatekeeperId` right now, or undefined when it may
 * open a session on it. `job` undefined is a chat whose job is missing, which has none.
 */
export function refuseJobConnection(job: JobRecord | undefined, now: Date, gatekeeperId: number)
    : string | undefined {
  if (!job) return UNREADABLE;
  let state = jobState(job, now);
  if (state !== "approved") return `The job is ${state}, so it has no access to any connection.`;
  if (!job.grants.some(grant => grant.connectionId === gatekeeperId)) {
    return "This connection is not granted to the job.";
  }
  return undefined;
}

// Whether one argument value, or each string of an array, is among `values`.
function argumentWithin(value: unknown, values: string[]): boolean {
  let candidates = typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;
  return candidates !== undefined && candidates.length > 0 &&
      candidates.every(candidate => typeof candidate === "string" && values.includes(candidate));
}

/**
 * Why `job` may not make `operation` through connection `gatekeeperId` right now, or undefined
 * when it may. Run before anything is sent to the service, once without `access` (before the tool
 * is resolved) and once with it. Each rule a grant carries must hold; a call that does not carry
 * the argument a rule names cannot be shown to stay in the target, so it is refused.
 */
export function refuseJobOperation(
    job: JobRecord | undefined, now: Date, gatekeeperId: number, operation: JobOperation)
    : string | undefined {
  let refusal = refuseJobConnection(job, now, gatekeeperId);
  if (refusal !== undefined) return refusal;
  let {definition, grants} = job!;
  let grant = grants.find(candidate => candidate.connectionId === gatekeeperId)!;
  let server = definition.servers.find(candidate => candidate.server === grant.server);
  if (!server) return `The job's definition has no "${grant.server}" service.`;
  if (operation.catalog) return undefined;
  if (grant.tools && !grant.tools.includes(operation.tool)) {
    return `The job's grant does not include the tool "${operation.tool}".`;
  }
  for (let rule of grant.resources ?? []) {
    if (!argumentWithin(operation.args[rule.argument], rule.values)) {
      return `The call must give "${rule.argument}" as one of the values the grant allows ` +
          `(${rule.values.join(", ")}).`;
    }
  }
  if (operation.access !== undefined && operation.access !== "read") {
    if (operation.access !== "write") return `Unknown access "${String(operation.access)}".`;
    if (grant.access !== "write" || server.maxAccess !== "write") {
      return `The job may only read through "${grant.server}", and this call changes something.`;
    }
  }
  return undefined;
}

/** Why `job` may not apply a queued write through connection `gatekeeperId`, or undefined. */
export function refuseJobWrite(job: JobRecord | undefined, now: Date, gatekeeperId: number)
    : string | undefined {
  let refusal = refuseJobConnection(job, now, gatekeeperId);
  if (refusal !== undefined) return refusal;
  let grant = job!.grants.find(candidate => candidate.connectionId === gatekeeperId)!;
  let server = job!.definition.servers.find(candidate => candidate.server === grant.server);
  return grant.access === "write" && server?.maxAccess === "write"
      ? undefined : "The job has no write access through this connection.";
}

/** Why `job` may not open a code, worktree or gadget session, or undefined. */
export function refuseJobCodeSession(job: JobRecord | undefined, now: Date): string | undefined {
  if (!job) return UNREADABLE;
  let state = jobState(job, now);
  if (state !== "approved") return `The job is ${state}, so it may not change anything.`;
  return job.definition.codeChange
      ? undefined : `The ${job.role} job does not change code, so it may not use this.`;
}

/**
 * The first message of a job's chat: the job, its stages, the standard skills' text (which the
 * server expanded, never the client), the handoff reference if any, and the user's input last.
 */
export function jobStartMessage(
    job: JobRecord, skills: {id: string, text: string}[], input: string): string {
  let {definition} = job;
  let parts = [
    `You are running the "${definition.title}" job (${definition.jobKind}).`,
    definition.summary,
    "Stages:\n" + definition.steps.map((step, index) => `${index + 1}. ${step}`).join("\n"),
    "Hand over: " + definition.deliverables.join("; ") + ".",
    "You may use only the connections this job was granted and only as it allows. A refusal " +
        "is final for this job: report it instead of looking for another way.",
  ];
  for (let skill of skills) parts.push(`## Skill: ${skill.id}\n\n${skill.text}`);
  if (job.handoff) {
    parts.push(
        `## Continues job ${job.handoff.jobId} (${job.handoff.role})\n\n` +
        `Its deliverables (${job.handoff.deliverables.join("; ")}) are in chat ` +
        `${job.handoff.chatId}. This is a reference only: that job's permissions and approval ` +
        `do not carry over to this one.`);
  }
  parts.push(`## Input\n\n${input}`);
  return parts.join("\n\n");
}
