import { describe, it, expect } from "vitest";
import type { JobGrantRequest, JobProposalRequest, JobRoleId } from "@gadgets/workshop-shared/api";
import {
  JOB_APPROVAL_TTL_MS, describeJob, jobBlockers, jobDefinition, jobDigest, jobState,
  listJobDefinitions, refuseJobCodeSession, refuseJobConnection, refuseJobOperation,
  refuseJobWrite, resolveJobGrants,
} from "../src/agent-jobs.js";
import type { JobRecord } from "../src/storage-schema/overseer-storage.js";

const NOW = new Date("2026-01-01T00:00:00Z");
const LATER = new Date(NOW.getTime() + JOB_APPROVAL_TTL_MS + 1);
const ROLES: JobRoleId[] = ["requirements", "implementation", "review", "design"];

const connections: Record<number, {title: string, vendorId?: string}> = {
  1: {title: "GitHub MCP", vendorId: "mcp"},
  2: {title: "Notion MCP", vendorId: "mcp_portal"},
  3: {title: "Pencil MCP", vendorId: "mcp"},
  4: {title: "Context Library", vendorId: "context"},
};
const lookup = (id: number) => connections[id];

function grants(role: JobRoleId, ...requests: JobGrantRequest[]) {
  return resolveJobGrants(jobDefinition(role), {grants: requests}, lookup);
}

function approvedJob(role: JobRoleId, ...requests: JobGrantRequest[]): JobRecord {
  return {
    id: "job-1", role, definition: jobDefinition(role), grants: grants(role, ...requests),
    digest: "x", proposedBy: "me", proposedAt: NOW,
    approval: {by: "me", at: NOW, expiresAt: new Date(NOW.getTime() + JOB_APPROVAL_TTL_MS)},
    chatId: 7,
  };
}

const readGithub: JobGrantRequest = {server: "GitHub", connectionId: 1, access: "read"};

describe("job definitions", () => {
  it("defines the four roles, each fetched on its own", () => {
    expect(listJobDefinitions().map(definition => definition.role)).toEqual(ROLES);
    for (let role of ROLES) {
      let definition = jobDefinition(role);
      expect(definition.role).toBe(role);
      expect(definition.skills.length).toBeGreaterThan(0);
      expect(definition.servers.length).toBeGreaterThan(0);
      expect(definition.deliverables.length).toBeGreaterThan(0);
      expect(definition.steps).toHaveLength(4);
      expect(definition.inputGuide).not.toBe("");
    }
  });

  it("refuses a role the server does not define", () => {
    expect(() => jobDefinition("owner" as JobRoleId)).toThrow(/Unknown job role/);
    expect(() => jobDefinition("__proto__" as JobRoleId)).toThrow(/Unknown job role/);
  });

  it("returns copies, so a caller cannot widen the definition", () => {
    jobDefinition("review").servers[0].maxAccess = "write";
    expect(jobDefinition("review").servers[0].maxAccess).toBe("read");
  });

  it("gives the review role no change authority", () => {
    let review = jobDefinition("review");
    expect(review.codeChange).toBe(false);
    expect(review.servers.every(server => server.maxAccess === "read")).toBe(true);
    expect(jobDefinition("implementation").codeChange).toBe(true);
    // Only the design job's Pencil service can ever be written through.
    let writers = ROLES.flatMap(role => jobDefinition(role).servers
        .filter(server => server.maxAccess === "write").map(server => `${role}:${server.server}`));
    expect(writers).toEqual(["design:Pencil"]);
  });

  it("names the standard skills of each role", () => {
    expect(jobDefinition("review").skills.map(skill => skill.id))
        .toEqual(["diff-review", "test-coverage"]);
    expect(jobDefinition("requirements").skills.map(skill => skill.id))
        .toEqual(["issue-triage", "repo-research", "acceptance-criteria"]);
  });
});

describe("resolveJobGrants", () => {
  it("resolves a read grant on an MCP connection", () => {
    expect(grants("review", readGithub)).toEqual([{...readGithub, connectionTitle: "GitHub MCP"}]);
    expect(grants("requirements")).toEqual([]);
  });

  it("refuses a service the role does not have", () => {
    expect(() => grants("review", {server: "Pencil", connectionId: 3, access: "read"}))
        .toThrow(/no "Pencil" service/);
  });

  it("refuses a write through a read-only service or role", () => {
    expect(() => grants("review", {...readGithub, access: "write"})).toThrow(/only read/);
    expect(() => grants("implementation", {...readGithub, access: "write"})).toThrow(/only read/);
    expect(() => grants("design", {server: "Notion", connectionId: 2, access: "write"}))
        .toThrow(/only read/);
  });

  it("refuses a connection that is missing or is not an MCP connection", () => {
    expect(() => grants("review", {...readGithub, connectionId: 99})).toThrow(/does not exist/);
    expect(() => grants("review", {...readGithub, connectionId: 4})).toThrow(/not an MCP/);
  });

  it("refuses to grant one connection twice", () => {
    expect(() => grants("review", readGithub, {...readGithub, server: "Notion"}))
        .toThrow(/twice/);
  });

  it("requires a design write to pin its tools and target", () => {
    let write: JobGrantRequest = {server: "Pencil", connectionId: 3, access: "write"};
    expect(() => grants("design", write)).toThrow(/must name the tools/);
    expect(() => grants("design", {...write, tools: ["update_node"]})).toThrow(/resource rule/);
    let resolved = grants("design", {
      ...write, tools: ["update_node"], resources: [{argument: "file", values: ["a.pen"]}],
    });
    expect(resolved[0]).toMatchObject({access: "write", tools: ["update_node"]});
  });

  it("refuses malformed tools and rules", () => {
    expect(() => grants("review", {...readGithub, tools: []})).toThrow(/tools/);
    expect(() => grants("review", {...readGithub, tools: ["a", "a"]})).toThrow(/repeat/);
    expect(() => grants("review", {
      ...readGithub, resources: [{argument: "", values: ["x"]}],
    })).toThrow(/name an argument/);
    expect(() => grants("review", {
      ...readGithub, resources: [{argument: "repo", values: []}],
    })).toThrow(/values/);
  });
});

describe("jobDigest", () => {
  it("changes with anything the approval covers", async () => {
    let base = {role: "review" as const, definition: jobDefinition("review"),
                grants: grants("review", readGithub)};
    let digest = await jobDigest(base);
    expect(await jobDigest({...base})).toBe(digest);
    expect(await jobDigest({...base, grants: []})).not.toBe(digest);
    let widened = jobDefinition("review");
    widened.skills.push({id: "extra", purpose: "x"});
    expect(await jobDigest({...base, definition: widened})).not.toBe(digest);
  });
});

describe("job state", () => {
  it("moves from proposed to approved, then lapses or is revoked", () => {
    let job = approvedJob("review", readGithub);
    expect(jobState({...job, approval: undefined}, NOW)).toBe("proposed");
    expect(jobState(job, NOW)).toBe("approved");
    expect(jobState(job, LATER)).toBe("expired");
    expect(jobState({...job, revokedAt: NOW}, NOW)).toBe("revoked");
  });

  it("lists the skills that do not resolve as blockers", () => {
    let skills = [{id: "diff-review", purpose: "", resolved: true},
                  {id: "test-coverage", purpose: "", resolved: false}];
    expect(jobBlockers(skills)).toEqual(
        ['The standard skill "test-coverage" is not available in this workspace.']);
    let described = describeJob(approvedJob("review", readGithub), skills, NOW);
    expect(described).toMatchObject({jobId: "job-1", state: "approved", chatId: 7});
    expect(described.blockers).toHaveLength(1);
  });
});

describe("refuseJobOperation", () => {
  let read = (tool: string, args: Record<string, unknown> = {}) => ({tool, args, access: "read" as const});

  it("allows a read inside the grant", () => {
    let job = approvedJob("review", readGithub);
    expect(refuseJobOperation(job, NOW, 1, read("get_pull_request"))).toBeUndefined();
    expect(refuseJobOperation(job, NOW, 1, {tool: "get_pull_request", args: {}})).toBeUndefined();
  });

  it("refuses everything when the job cannot be read", () => {
    expect(refuseJobOperation(undefined, NOW, 1, read("t"))).toMatch(/cannot be read/);
    expect(refuseJobConnection(undefined, NOW, 1)).toMatch(/cannot be read/);
    expect(refuseJobCodeSession(undefined, NOW)).toMatch(/cannot be read/);
    expect(refuseJobWrite(undefined, NOW, 1)).toMatch(/cannot be read/);
  });

  it("refuses a connection the job was not granted", () => {
    let job = approvedJob("review", readGithub);
    expect(refuseJobOperation(job, NOW, 2, read("t"))).toMatch(/not granted/);
  });

  it("refuses an unapproved, expired or revoked job", () => {
    let job = approvedJob("review", readGithub);
    expect(refuseJobOperation({...job, approval: undefined}, NOW, 1, read("t")))
        .toMatch(/proposed/);
    expect(refuseJobOperation(job, LATER, 1, read("t"))).toMatch(/expired/);
    expect(refuseJobOperation({...job, revokedAt: NOW}, NOW, 1, read("t"))).toMatch(/revoked/);
  });

  it("refuses a write for a read grant, and for the review role even if a record says write", () => {
    let job = approvedJob("review", readGithub);
    expect(refuseJobOperation(job, NOW, 1, {tool: "create_issue", args: {}, access: "write"}))
        .toMatch(/only read/);
    // A record whose grant claims write on a read-only service still cannot write.
    let forged: JobRecord = {...job, grants: [{...job.grants[0], access: "write"}]};
    expect(refuseJobOperation(forged, NOW, 1, {tool: "x", args: {}, access: "write"}))
        .toMatch(/only read/);
    expect(refuseJobWrite(forged, NOW, 1)).toMatch(/no write access/);
    expect(refuseJobWrite(job, NOW, 1)).toMatch(/no write access/);
  });

  it("pins tools and resource arguments", () => {
    let job = approvedJob("review", {
      ...readGithub, tools: ["get_file"],
      resources: [{argument: "repo", values: ["acme/app"]}],
    });
    expect(refuseJobOperation(job, NOW, 1, read("get_file", {repo: "acme/app"}))).toBeUndefined();
    expect(refuseJobOperation(job, NOW, 1, read("list_repos", {repo: "acme/app"})))
        .toMatch(/does not include the tool/);
    expect(refuseJobOperation(job, NOW, 1, read("get_file", {repo: "acme/other"})))
        .toMatch(/"repo"/);
    // A call that cannot be shown to stay in the target is refused.
    expect(refuseJobOperation(job, NOW, 1, read("get_file"))).toMatch(/"repo"/);
    expect(refuseJobOperation(job, NOW, 1, read("get_file", {repo: 3}))).toMatch(/"repo"/);
    expect(refuseJobOperation(job, NOW, 1, read("get_file", {repo: ["acme/app", "acme/x"]})))
        .toMatch(/"repo"/);
    expect(refuseJobOperation(job, NOW, 1, read("get_file", {repo: []}))).toMatch(/"repo"/);
    expect(refuseJobOperation(job, NOW, 1, read("get_file", {repo: ["acme/app"]})))
        .toBeUndefined();
  });

  it("allows a pinned design write only on the named tool and target", () => {
    let job = approvedJob("design", {
      server: "Pencil", connectionId: 3, access: "write", tools: ["update_node"],
      resources: [{argument: "file", values: ["a.pen"]}],
    });
    let write = (tool: string, file: string) =>
        refuseJobOperation(job, NOW, 3, {tool, access: "write", args: {file}});
    expect(write("update_node", "a.pen")).toBeUndefined();
    expect(write("update_node", "b.pen")).toMatch(/"file"/);
    expect(write("delete_node", "a.pen")).toMatch(/does not include/);
    expect(refuseJobWrite(job, NOW, 3)).toBeUndefined();
  });
});

describe("handoff", () => {
  it("is a job of its own: nothing carries over from the source's grants or approval", async () => {
    let source = approvedJob("requirements", readGithub);
    let handoff = {jobId: source.id, role: source.role, chatId: 7,
                   deliverables: source.definition.deliverables};
    let next: JobRecord = {
      id: "job-2", role: "implementation", definition: jobDefinition("implementation"),
      grants: [], handoff, digest: "y", proposedBy: "me", proposedAt: NOW,
    };
    expect(jobState(next, NOW)).toBe("proposed");
    expect(refuseJobConnection(next, NOW, 1)).toMatch(/proposed/);
    expect(describeJob(next, [], NOW).handoff).toEqual(handoff);
    expect(JSON.stringify(describeJob(next, [], NOW).handoff)).not.toContain("GitHub");
    expect(await jobDigest({role: next.role, definition: next.definition, grants: [], handoff}))
        .not.toBe(await jobDigest({role: next.role, definition: next.definition, grants: []}));
  });

  it("gives a code session only to an approved job that may change code", () => {
    expect(refuseJobCodeSession(approvedJob("implementation"), NOW)).toBeUndefined();
    expect(refuseJobCodeSession(approvedJob("review"), NOW)).toMatch(/does not change code/);
    expect(refuseJobCodeSession(approvedJob("implementation"), LATER)).toMatch(/expired/);
  });
});

describe("proposal requests", () => {
  it("rejects more connections than a job may hold", () => {
    let request: JobProposalRequest = {
      grants: Array.from({length: 9}, (_, i) => ({server: "GitHub", connectionId: i, access: "read"})),
    };
    expect(() => resolveJobGrants(jobDefinition("review"), request, lookup)).toThrow(/at most/);
  });
});
