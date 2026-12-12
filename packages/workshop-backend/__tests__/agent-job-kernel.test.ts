// Agent jobs through the kernel (see agent-jobs.ts): what a job's chat may reach and when, judged
// at the chokepoints OverseerImpl owns. The gatekeeper facet is a plain object, as in
// branch-approval.test.ts; packages/mcp-shared's session tests cover the gatekeeper's half.

import { env, RpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobGrantRequest, JobRoleId, Overseer } from "@gadgets/workshop-shared/api";
import type { JobOperation } from "@gadgets/workshop-shared/gatekeeper";
import type { OverseerDurableObject } from "../src/overseer";
import type { UserDurableObject } from "../src/user";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import type { ActionRecord, GatekeeperCaller } from "../src/storage-schema/overseer-storage";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

type Impl = OverseerDurableObject["impl"];

const MCP = 7;        // an MCP connection
const MCP_2 = 9;      // another MCP connection, never granted
const SKILLS = 8;     // the connection that offers the skill commands
const USER = {type: "user" as const, id: "approver", name: "Approver"};
const PLAIN = {type: "gatekeeper", vendorId: "mcp", typeUrlPattern: "https://*"} as const;
const READ_GITHUB: JobGrantRequest = {server: "GitHub", connectionId: MCP, access: "read"};
const DESIGN_WRITE: JobGrantRequest = {
  server: "Pencil", connectionId: MCP, access: "write", tools: ["update_node"],
  resources: [{argument: "file", values: ["a.pen"]}],
};
const EDITS = {tag: "edit", label: "Edits"};
const agent = (chatId: number): GatekeeperCaller => ({from: "agent", chatId});

afterEach(() => { vi.restoreAllMocks(); });

// Every skill name the four roles use, offered as a command by the SKILLS connection.
const SKILL_NAMES = ["issue-triage", "repo-research", "acceptance-criteria", "implementation",
  "test-coverage", "repo-conventions", "diff-review", "product-design", "interaction-design",
  "accessibility-review"];

// A gatekeeper that applies one action at a time, and offers the skill commands.
function gatekeeper() {
  const applied: number[] = [];
  const facet = {
    async applyAction(action: number) { applied.push(action); },
    async rejectAction() {},
    async getSlashCommandProvider() {
      return {
        list: async () => SKILL_NAMES.map(name => ({id: name, name, description: name})),
        invoke: async (id: string) => ({message: `Text of the ${id} skill.`}),
        [Symbol.dispose]() {},
      };
    },
  };
  return {applied, facet};
}

// A workspace owned by a real user with ordinary chats 1 and 2 and MCP connections MCP and MCP_2.
async function workspace(skills = true) {
  const gk = gatekeeper();
  const stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
  const user = env.TEST_USER.getByName(crypto.randomUUID());
  await runInDurableObject(user, instance => { instance["storage"].profile.put(USER); });
  await user.newWorkspace(stub.id.toString(), "Jobs");
  const visit = <T>(fn: (impl: Impl) => T | Promise<T>) =>
    runInDurableObject(env.TEST_OVERSEER.get(stub.id), ({impl}) => fn(impl));
  await visit(impl => {
    impl.storage.version.put(OVERSEER_STORAGE_VERSION);
    impl.storage.ownerId.put(user.id.toString());
    impl.ownerId = user.id.toString();
    impl.storage.gatekeepers.put(
        {id: MCP, class: {} as never, creationSpec: PLAIN, resourceTitle: "GitHub MCP"});
    impl.storage.gatekeepers.put(
        {id: MCP_2, class: {} as never, creationSpec: PLAIN, resourceTitle: "Other MCP"});
    if (skills) {
      impl.storage.gatekeepers.put({
        id: SKILLS, class: {} as never, hasSlashCommands: true, resourceTitle: "Skills",
        creationSpec: {...PLAIN, vendorId: "context"},
      });
    }
    for (const [id, title] of [[1, "Ordinary"], [2, "Other"]] as const) {
      impl.storage.chatMeta.put(
          {id, title, started: new Date(0), lastActive: new Date(id), mode: "auto"});
    }
    vi.spyOn(impl, "getGatekeeperFacet").mockResolvedValue(gk.facet as never);
    // The commands the SKILLS connection lists (the deployment's KV, which the real listing
    // reads the admin config from, is not bound in this pool).
    vi.spyOn(impl, "listSlashCommands").mockResolvedValue(skills ? SKILL_NAMES.map(name => ({
      selection: {gatekeeperId: SKILLS, commandId: name}, name, description: name,
      providerLabel: "Skills",
    })) : []);
  });
  // Runs `fn` inside the workspace with the real client opened there as its owner, so that a
  // refusal reaches the test as a rejection and is not also reported by the pool as unhandled.
  const inside = <T>(fn: (impl: Impl, overseer: Overseer) => Promise<T>) =>
    runInDurableObject(env.TEST_OVERSEER.get(stub.id), async instance => {
      using overseer = await instance.open(user.id.toString(), USER.id, new RpcStub(() => {}));
      return fn(instance.impl, overseer);
    });
  return {visit, inside, gk, userId: user.id.toString()};
}

// Proposes, approves and starts a job, returning the ids.
async function startedJob(
    ws: Awaited<ReturnType<typeof workspace>>, role: JobRoleId, ...grants: JobGrantRequest[]) {
  return ws.inside(async (_impl, overseer) => {
    const proposal = await overseer.proposeJob(role, {grants});
    await overseer.approveJob(proposal.jobId, proposal.digest);
    const chatId = await overseer.startJob(proposal.jobId, "Review PR 12", null, "review");
    return {jobId: proposal.jobId, chatId};
  });
}

const description = (autoApprovable = false) => ({
  title: "Create an issue", description: "", implementsRevert: false, autoApprovable,
  actionKind: EDITS,
});

function record(impl: Impl, action: number): ActionRecord & {type: "action"} {
  const found = [...impl.storage.actions.list()]
      .find(r => r.type === "action" && r.gatekeeperId === MCP && r.action === action);
  if (found?.type !== "action") throw new Error(`No record of action ${action}`);
  return found;
}

const read = (tool = "get_pull_request", args: Record<string, unknown> = {}): JobOperation =>
  ({tool, access: "read", args});

describe("proposing, approving and starting a job", () => {
  it("gives each role's definition on its own, and refuses an unknown one", async () => {
    const ws = await workspace();
    await ws.inside(async (_impl, overseer) => {
      expect((await overseer.listJobDefinitions()).map(definition => definition.role))
          .toEqual(["requirements", "implementation", "review", "design"]);
      expect(await overseer.getJobDefinition("review"))
          .toMatchObject({role: "review", codeChange: false});
      await expect((async () => overseer.getJobDefinition("owner" as never))()).rejects.toThrow();
    });
  });

  it("offers only MCP connections to grant", async () => {
    const ws = await workspace();
    await ws.inside(async (_impl, overseer) => {
      const offered = (await overseer.listJobConnections()).map(connection => connection.connectionId);
      expect(offered).toContain(MCP);
      expect(offered).not.toContain(SKILLS);
    });
  });

  it("holds a proposal that grants nothing until it is approved", async () => {
    const ws = await workspace();
    await ws.inside(async (impl, overseer) => {
      const proposal = await overseer.proposeJob("review", {grants: [READ_GITHUB]});
      expect(proposal).toMatchObject({state: "proposed", blockers: [], role: "review"});
      expect(proposal.grants).toEqual([{...READ_GITHUB, connectionTitle: "GitHub MCP"}]);
      expect(impl.checkJobOperation.bind(impl, MCP, agent(1), read())).not.toThrow();
      await expect(overseer.startJob(proposal.jobId, "go", null, "review"))
          .rejects.toThrow(/proposed/);
    });
  });

  it("refuses a request outside the definition, with the reason", async () => {
    const ws = await workspace();
    await ws.inside(async (_impl, overseer) => {
      await expect(overseer.proposeJob("review", {grants: [{...READ_GITHUB, access: "write"}]}))
          .rejects.toThrow(/only read/);
      await expect(overseer.proposeJob("review", {
        grants: [{server: "Pencil", connectionId: MCP, access: "read"}],
      })).rejects.toThrow(/no "Pencil" service/);
      await expect(overseer.proposeJob("review", {
        grants: [{...READ_GITHUB, connectionId: SKILLS}],
      })).rejects.toThrow(/not an MCP/);
    });
  });

  it("will not approve a job whose skills do not resolve", async () => {
    const ws = await workspace(false);
    await ws.inside(async (_impl, overseer) => {
      const proposal = await overseer.proposeJob("review", {grants: [READ_GITHUB]});
      expect(proposal.blockers).toHaveLength(2);
      await expect(overseer.approveJob(proposal.jobId, proposal.digest))
          .rejects.toThrow(/not available/);
    });
  });

  it("will not approve a digest it did not propose, or approve twice", async () => {
    const ws = await workspace();
    await ws.inside(async (_impl, overseer) => {
      const proposal = await overseer.proposeJob("review", {grants: [READ_GITHUB]});
      await expect(overseer.approveJob(proposal.jobId, "0".repeat(64)))
          .rejects.toThrow(/Review it again/);
      expect(await overseer.approveJob(proposal.jobId, proposal.digest))
          .toMatchObject({state: "approved"});
      await expect(overseer.approveJob(proposal.jobId, proposal.digest)).rejects.toThrow(/approved/);
    });
  });

  it("will not approve what changed after it was read", async () => {
    const ws = await workspace();
    await ws.inside(async (impl, overseer) => {
      const proposal = await overseer.proposeJob("review", {grants: [READ_GITHUB]});
      impl.storage.gatekeepers.put(
          {id: MCP, class: {} as never, creationSpec: PLAIN, resourceTitle: "Renamed"});
      await expect(overseer.approveJob(proposal.jobId, proposal.digest)).rejects.toThrow(/changed/);
    });
  });

  it("starts a chat with the skills put before the input, once", async () => {
    const ws = await workspace();
    const {jobId, chatId} = await startedJob(ws, "review", READ_GITHUB);
    await ws.inside(async (impl, overseer) => {
      const first = [...impl.storage.chats.list()].find(message =>
          message.chatId === chatId && message.type === "message");
      expect(first).toMatchObject({type: "message"});
      const text = (first as {message: string}).message;
      expect(text).toContain("Text of the diff-review skill.");
      expect(text).toContain("Text of the test-coverage skill.");
      expect(text.endsWith("Review PR 12")).toBe(true);
      expect(impl.storage.jobs.get(jobId)?.chatId).toBe(chatId);
      expect(await overseer.getChatJob(chatId)).toMatchObject({jobId, state: "approved", chatId});
      expect(await overseer.getChatJob(1)).toBeNull();
      await expect(overseer.startJob(jobId, "again", null, "review")).rejects.toThrow(/started/);
    });
  });
});

describe("what a job's chat may reach", () => {
  it("leaves an ordinary chat alone, whatever it asks", async () => {
    const {visit} = await workspace();
    await visit(impl => {
      expect(() => impl.checkJobOperation(MCP, agent(1), {tool: "x", access: "write", args: {}}))
          .not.toThrow();
      expect(() => impl.assertJobMayOpenSession(agent(1), MCP_2)).not.toThrow();
      expect(impl.jobToolPolicy(1)).toBeUndefined();
    });
  });

  it("judges each call against the job's grant", async () => {
    const ws = await workspace();
    const {chatId} = await startedJob(ws, "review", {
      ...READ_GITHUB, resources: [{argument: "repo", values: ["acme/app"]}],
    });
    await ws.visit(impl => {
      const check = (connection: number, operation: JobOperation) =>
          () => impl.checkJobOperation(connection, agent(chatId), operation);
      expect(check(MCP, read("get_pull_request", {repo: "acme/app"}))).not.toThrow();
      // Out of the target, unpinnable, a write, or another connection: refused.
      expect(check(MCP, read("get_pull_request", {repo: "acme/other"}))).toThrow(/"repo"/);
      expect(check(MCP, read("get_pull_request"))).toThrow(/"repo"/);
      expect(check(MCP, {tool: "create_issue", access: "write", args: {repo: "acme/app"}}))
          .toThrow(/only read/);
      expect(check(MCP_2, read())).toThrow(/not granted/);
      // A gadget the chat runs is the chat's own, and a user's session is not.
      expect(() => impl.checkJobOperation(MCP_2, {from: "gadget", chatId, gadgetId: 3}, read()))
          .toThrow(/not granted/);
      expect(() => impl.checkJobOperation(MCP_2, {from: "user", chatId}, read())).not.toThrow();
    });
  });

  it("opens no session on a connection that was not granted, and none for code, fetch or edits",
      async () => {
    const ws = await workspace();
    const {chatId} = await startedJob(ws, "review", READ_GITHUB);
    await ws.visit(async impl => {
      expect(() => impl.assertJobMayOpenSession(agent(chatId), MCP)).not.toThrow();
      expect(() => impl.assertJobMayOpenSession(agent(chatId), MCP_2)).toThrow(/not granted/);
      expect(() => impl.assertJobMayOpenSession(agent(chatId), SKILLS)).toThrow(/not granted/);
      await expect(impl.startGatekeeperSession({type: "git"}, agent(chatId)))
          .rejects.toThrow(/does not change code/);
      await expect(impl.startGatekeeperSession({type: "gadget", id: 3}, agent(chatId)))
          .rejects.toThrow(/does not change code/);
      expect(await impl.authorizeFetch(agent(chatId), undefined, "GET", "https://example.com/"))
          .toMatchObject({allowed: false, message: expect.stringMatching(/may not fetch/)});
      expect(impl.jobToolPolicy(chatId)).toEqual({codeChange: false});
    });
  });

  it("lets an implementation job change code and nothing else more", async () => {
    const ws = await workspace();
    const {chatId} = await startedJob(ws, "implementation", READ_GITHUB);
    await ws.visit(impl => {
      expect(impl.jobToolPolicy(chatId)).toEqual({codeChange: true});
      expect(() => impl.checkJobOperation(
          MCP, agent(chatId), {tool: "push", access: "write", args: {}})).toThrow(/only read/);
    });
  });

  it("refuses a job chat that has no readable job, and a job that has lapsed", async () => {
    const ws = await workspace();
    const {chatId, jobId} = await startedJob(ws, "review", READ_GITHUB);
    await ws.visit(impl => {
      const allowed = () => impl.checkJobOperation(MCP, agent(chatId), read());
      expect(allowed).not.toThrow();

      // Past its date.
      const job = impl.storage.jobs.get(jobId)!;
      impl.storage.jobs.put({...job, approval: {...job.approval!, expiresAt: new Date(0)}});
      expect(allowed).toThrow(/expired/);
      impl.storage.jobs.put(job);
      expect(allowed).not.toThrow();

      // Its record unreadable: the chat holds nothing.
      impl.storage.jobs.delete(jobId);
      expect(allowed).toThrow(/cannot be read/);
      expect(() => impl.assertJobMayOpenSession(agent(chatId), MCP)).toThrow(/cannot be read/);
      expect(impl.jobToolPolicy(chatId)).toEqual({codeChange: false});
    });
  });

  it("ends at once when revoked, and when a connection it covers is removed", async () => {
    const ws = await workspace();
    const first = await startedJob(ws, "review", READ_GITHUB);
    const second = await startedJob(ws, "requirements", READ_GITHUB);
    await ws.inside(async (impl, overseer) => {
      expect(await overseer.revokeJob(first.jobId)).toMatchObject({state: "revoked"});
      expect(() => impl.checkJobOperation(MCP, agent(first.chatId), read())).toThrow(/revoked/);
      expect(() => impl.checkJobOperation(MCP, agent(second.chatId), read())).not.toThrow();
      impl.removeGatekeeper(MCP);
      expect(impl.storage.jobs.get(second.jobId)?.revokedAt).toBeInstanceOf(Date);
      expect(() => impl.checkJobOperation(MCP, agent(second.chatId), read())).toThrow(/revoked/);
    });
  });
});

describe("a job's writes", () => {
  it("queues none through a read grant, and an ordinary chat's writes are untouched", async () => {
    const ws = await workspace();
    const {chatId} = await startedJob(ws, "review", READ_GITHUB);
    await ws.visit(async impl => {
      await expect(impl.submitAction(MCP, 1, description(), agent(chatId)))
          .rejects.toThrow(/no write access/);
      await impl.submitAction(MCP, 2, description(), agent(1));
      expect(record(impl, 2).jobId).toBeUndefined();
    });
  });

  it("keeps the job on a queued write, never applies it automatically, and applies it once approved",
      async () => {
    const ws = await workspace();
    const {chatId, jobId} = await startedJob(ws, "design", DESIGN_WRITE);
    await ws.visit(async impl => {
      // The chat is in Auto and the gatekeeper calls the action auto-approvable.
      await impl.submitAction(MCP, 1, description(true), agent(chatId));
      expect(record(impl, 1).jobId).toBe(jobId);
      await impl.autoAcceptBranch(chatId, ws.userId);
      expect(record(impl, 1).state).toBe("pending");
      expect(ws.gk.applied).toEqual([]);

      await impl.applyPendingAction(record(impl, 1), USER);
      expect(ws.gk.applied).toEqual([1]);
      expect(record(impl, 1).state).toBe("approved");
    });
  });

  it("refuses to apply a queued write once the job is revoked, lapsed or unreadable", async () => {
    const ws = await workspace();
    const {chatId, jobId} = await startedJob(ws, "design", DESIGN_WRITE);
    await ws.visit(async impl => {
      for (const action of [1, 2, 3]) {
        await impl.submitAction(MCP, action, description(), agent(chatId));
      }
      const job = impl.storage.jobs.get(jobId)!;

      impl.storage.jobs.put({...job, revokedAt: new Date()});
      await expect(impl.applyPendingAction(record(impl, 1), USER)).rejects.toThrow(/revoked/);
      expect(record(impl, 1).applyError).toMatchObject({
        message: expect.stringMatching(/revoked/), retryable: false,
      });

      impl.storage.jobs.put({...job, approval: {...job.approval!, expiresAt: new Date(0)}});
      await expect(impl.applyPendingAction(record(impl, 2), USER)).rejects.toThrow(/expired/);

      impl.storage.jobs.delete(jobId);
      await expect(impl.applyPendingAction(record(impl, 3), USER)).rejects.toThrow(/cannot be read/);

      // Nothing was sent, and every action is still pending for the approver to deny.
      expect(ws.gk.applied).toEqual([]);
      expect([1, 2, 3].map(action => record(impl, action).state))
          .toEqual(["pending", "pending", "pending"]);
    });
  });

  it("refuses the apply after a revoke through the RPC too", async () => {
    const ws = await workspace();
    const {chatId, jobId} = await startedJob(ws, "design", DESIGN_WRITE);
    await ws.inside(async (impl, overseer) => {
      await impl.submitAction(MCP, 1, description(), agent(chatId));
      await overseer.revokeJob(jobId);
      await expect(overseer.approveAction(record(impl, 1).id)).rejects.toThrow(/revoked/);
      expect(ws.gk.applied).toEqual([]);
    });
  });
});

describe("handing a job over", () => {
  it("gives the next job a reference to the deliverables and no authority", async () => {
    const ws = await workspace();
    const source = await startedJob(ws, "requirements", READ_GITHUB);
    await ws.inside(async (impl, overseer) => {
      const next = await overseer.proposeJob(
          "implementation", {grants: [], handoffFrom: source.jobId});
      expect(next).toMatchObject({state: "proposed", grants: []});
      expect(next.handoff).toEqual({
        jobId: source.jobId, role: "requirements", chatId: source.chatId,
        deliverables: ["Grounds", "Assumptions", "Open questions", "Acceptance criteria"],
      });
      const approved = await overseer.approveJob(next.jobId, next.digest);
      const chatId = await overseer.startJob(next.jobId, "Implement it", null, "review");
      expect(approved.handoff).toEqual(next.handoff);
      // The source's grant did not carry over, though its connection is the same one.
      expect(() => impl.checkJobOperation(MCP, agent(source.chatId), read())).not.toThrow();
      expect(() => impl.checkJobOperation(MCP, agent(chatId), read())).toThrow(/not granted/);
      const first = [...impl.storage.chats.list()].find(message =>
          message.chatId === chatId && message.type === "message") as {message: string};
      expect(first.message).toContain(`chat ${source.chatId}`);
      expect(first.message).toContain("do not carry over");
    });
  });

  it("will not continue from a job that has not run, or one that is not there", async () => {
    const ws = await workspace();
    await ws.inside(async (_impl, overseer) => {
      const idle = await overseer.proposeJob("requirements", {grants: []});
      await expect(overseer.proposeJob("design", {grants: [], handoffFrom: idle.jobId}))
          .rejects.toThrow(/not run/);
      await expect(overseer.proposeJob("design", {grants: [], handoffFrom: "missing"}))
          .rejects.toThrow(/No such job/);
    });
  });
});

describe("what a job's chat is told", () => {
  it("takes no slash command", async () => {
    const ws = await workspace();
    const {chatId} = await startedJob(ws, "review", READ_GITHUB);
    await ws.inside(async (_impl, overseer) => {
      await expect(overseer.sendChatMessage(
          chatId, {id: {gatekeeperId: SKILLS, commandId: "diff-review"}, args: ""}, null))
          .rejects.toThrow(/takes no slash commands/);
    });
  });
});
