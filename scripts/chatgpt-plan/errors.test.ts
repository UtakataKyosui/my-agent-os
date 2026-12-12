import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ChatGptPlanError,
  classifyAppServerFailure,
  classifyHttpFailure,
  describeFailure,
  findPlanErrorCode,
} from "./errors.ts";

const structured = (code: string) => ({ error: { code, param: "tools", message: "must not be echoed" } });

describe("classifyHttpFailure", () => {
  const cases: [number, string, string][] = [
    [403, "subscription_sharing_user_not_eligible", "stop"],
    [429, "subscription_sharing_usage_limit_exceeded", "manage_usage"],
    [503, "subscription_sharing_usage_unavailable", "retry_later"],
    [400, "subscription_sharing_unsupported_capability", "fix_request"],
    [403, "subscription_sharing_route_not_supported", "fix_configuration"],
    [401, "subscription_sharing_invalid_user", "sign_in_again"],
    [403, "chatpass_v2_scope_not_authorized", "fix_configuration"],
    [403, "chatpass_v2_invalid_authorization_context", "fix_configuration"],
    [503, "subscription_sharing_user_unavailable", "retry_later"],
  ];
  for (const [status, code, recovery] of cases) {
    it(`${code} → ${recovery}`, () => {
      const error = classifyHttpFailure(status, structured(code), "req_9");
      assert.equal(error.code, code);
      assert.equal(error.recovery, recovery);
      assert.equal(error.status, status);
      assert.equal(error.requestId, "req_9");
      assert.equal(error.message.includes("must not be echoed"), false);
    });
  }

  it("classifies a pre-stream admission body by status, treating the message as diagnostic text", () => {
    assert.equal(classifyHttpFailure(401, { detail: "nope" }).recovery, "sign_in_again");
    assert.equal(classifyHttpFailure(403, { detail: "region" }).recovery, "stop");
    assert.equal(classifyHttpFailure(503, { detail: "off" }).recovery, "retry_later");
    assert.equal(classifyHttpFailure(401, "plain text").code, "admission_unauthorized");
  });

  it("finds a documented code inside a detail message", () => {
    assert.equal(
      classifyHttpFailure(429, { detail: "blocked: subscription_sharing_usage_limit_exceeded" }).recovery,
      "manage_usage",
    );
  });

  it("never reports an API-key fallback as a recovery", () => {
    const recoveries = new Set<string>();
    for (const [status, code] of cases) recoveries.add(classifyHttpFailure(status, structured(code)).recovery);
    for (const status of [400, 401, 403, 429, 500, 503]) recoveries.add(classifyHttpFailure(status, undefined).recovery);
    assert.deepEqual([...recoveries].filter(recovery => /key|billing|fallback/i.test(recovery)), []);
  });
});

describe("classifyAppServerFailure", () => {
  it("maps Codex error info", () => {
    assert.equal(classifyAppServerFailure("x", "usageLimitExceeded").recovery, "manage_usage");
    assert.equal(classifyAppServerFailure("x", "unauthorized").code, "unauthorized");
    assert.equal(classifyAppServerFailure("x", "serverOverloaded").recovery, "retry_later");
    assert.equal(classifyAppServerFailure("x", "modelNotFound").recovery, "fix_request");
    assert.equal(classifyAppServerFailure("x", { httpConnectionFailed: { httpStatusCode: 503 } }).recovery, "retry_later");
    assert.equal(classifyAppServerFailure("x", { responseStreamDisconnected: {} }).recovery, "retry_later");
    assert.equal(classifyAppServerFailure("x", undefined).recovery, "stop");
  });

  it("prefers a documented code in the message", () => {
    const error = classifyAppServerFailure("429 subscription_sharing_user_not_eligible", "rateLimitExceeded");
    assert.equal(error.code, "subscription_sharing_user_not_eligible");
  });
});

describe("findPlanErrorCode", () => {
  it("only recognizes documented codes", () => {
    assert.equal(findPlanErrorCode("subscription_sharing_made_up"), undefined);
    assert.equal(findPlanErrorCode(undefined), undefined);
  });
});

describe("describeFailure", () => {
  it("names the code, status and request ID, and what to do next", () => {
    const text = describeFailure(classifyHttpFailure(429, structured("subscription_sharing_usage_limit_exceeded"), "req_1"));
    assert.match(text, /subscription_sharing_usage_limit_exceeded status=429 request_id=req_1/);
    assert.match(text, /ChatGPT Settings → Usage/);
    assert.match(text, /No other billing path was used/);
  });

  it("does not suggest an API key", () => {
    for (const recovery of ["manage_usage", "sign_in_again", "enable_plan_usage", "retry_later", "stop"] as const) {
      assert.doesNotMatch(describeFailure(new ChatGptPlanError("c", "m", { recovery })), /API key/i);
    }
  });
});
