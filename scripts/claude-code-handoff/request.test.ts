import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkRequest, isCredentialFileName, MAX_REQUEST_BYTES } from "./request.ts";

function refusalOf(raw: string): string[] {
  const result = checkRequest(raw);
  assert.equal(result.ok, false, `expected a refusal for ${JSON.stringify(raw)}`);
  return result.ok ? [] : result.reasons;
}

describe("checkRequest", () => {
  it("accepts an ordinary request and returns exactly the text that will be delivered", () => {
    const result = checkRequest("  Summarise the open TODOs.\r\nKeep it short.\n\n");
    assert.deepEqual(result, { ok: true, text: "Summarise the open TODOs.\nKeep it short." });
  });

  it("accepts text that mentions credentials without containing one", () => {
    assert.equal(checkRequest("Explain how ANTHROPIC_API_KEY is picked up by the CLI.").ok, true);
    assert.equal(checkRequest("Rotate the key stored in $ANTHROPIC_API_KEY=<redacted>.").ok, true);
  });

  it("refuses an empty request and an oversized one", () => {
    assert.match(refusalOf("  \n ").join(), /empty/);
    assert.match(refusalOf("a".repeat(MAX_REQUEST_BYTES + 1)).join(), /larger than/);
  });

  const credentials: Array<[string, string]> = [
    ["Anthropic key", "use sk-ant-api03-AbCdEfGhIjKlMnOp"],
    ["OpenAI-style key", "key sk-proj-abcdefghijklmnopqrstuvwx"],
    ["Bearer token", "Authorization: Bearer abcdefghijklmnop1234567890"],
    ["JWT", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuv"],
    ["AWS key id", "AKIAABCDEFGHIJKLMNOP is the id"],
    ["GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["Slack token", "xoxb-1234567890-abcdefghij"],
    ["private key", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["credential JSON", '{"claudeAiOauth":{"accessToken":"abc"}}'],
    ["session cookie", "sessionKey=abcdefgh12345678"],
    ["secret assignment", "ANTHROPIC_API_KEY=abcdefghijkl"],
    ["generic secret assignment", "export DB_PASSWORD: hunter2hunter2"],
  ];
  for (const [label, text] of credentials) {
    it(`refuses a credential (${label}) without repeating it`, () => {
      const reasons = refusalOf(`Please look at this. ${text}`);
      assert.match(reasons.join(), /credential/);
      for (const reason of reasons) {
        assert.ok(!reason.includes(text), "the refusal must not quote the match");
        assert.ok(!/sk-ant-api03|hunter2|AKIAABCDEFGH|ghp_abcdef/.test(reason));
      }
    });
  }

  const hidden: Array<[string, string]> = [
    ["ANSI escape", "hello \u001b[2J world"],
    ["NUL", "hello\u0000world"],
    ["lone carriage return", "hello\rworld"],
    ["bidi override", "hello \u202Eworld"],
    ["zero-width space", "hel\u200Blo"],
    ["Unicode tag character", "hello \u{E0041}"],
    ["byte order mark inside the text", "hel\uFEFFlo"],
    ["line separator", "hello\u2028world"],
  ];
  for (const [label, text] of hidden) {
    it(`refuses ${label}, which the preview could not show faithfully`, () => {
      assert.match(refusalOf(text).join(), /control or invisible/);
    });
  }

  it("refuses a lone surrogate", () => {
    assert.match(refusalOf("hello \uD800").join(), /Unicode/);
  });

  for (const first of ["-", "/", "!", "#"]) {
    it(`refuses a request that opens with "${first}"`, () => {
      assert.match(refusalOf(`${first}login now`).join(), /starts with/);
    });
  }

  it("treats the first character after trimming as the opening one", () => {
    assert.match(refusalOf("   /logout").join(), /starts with "\/"/);
  });

  it("allows those characters later in the text", () => {
    assert.equal(checkRequest("Run `ls -la` and read /etc/hosts! Then #tag").ok, true);
  });
});

describe("isCredentialFileName", () => {
  it("names the files whose job is to hold credentials", () => {
    for (const name of [".credentials.json", ".netrc", ".env", ".env.local", "id_ed25519"]) {
      assert.equal(isCredentialFileName(name), true, name);
    }
    for (const name of ["request.md", "env.md", "notes.txt"]) {
      assert.equal(isCredentialFileName(name), false, name);
    }
  });
});
