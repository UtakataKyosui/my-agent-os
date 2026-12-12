import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchDiscovery, verifyIdToken } from "./id-token.ts";
import { makeSigningKey, signJwt } from "./__tests__/support.ts";

const NOW = 1_800_000_000_000;
const claims = (overrides: Record<string, unknown> = {}) => ({
  iss: "https://auth.openai.com",
  aud: "oaiapp_1",
  sub: "sub_1",
  email: "a@example.com",
  nonce: "n1",
  exp: NOW / 1000 + 3600,
  ...overrides,
});

function jwksFetch(...keys: ReturnType<typeof makeSigningKey>[]): typeof fetch {
  return (async () => Response.json({ keys: keys.map(key => key.jwk) })) as unknown as typeof fetch;
}
const discovery = { jwksUri: "https://auth.openai.com/.well-known/jwks.json", revocationEndpoint: undefined };

async function verify(key: ReturnType<typeof makeSigningKey>, tokenClaims: Record<string, unknown>, published = [key]) {
  return verifyIdToken({
    fetchFn: jwksFetch(...published),
    discovery,
    idToken: signJwt(key, tokenClaims),
    audience: "oaiapp_1",
    nonce: "n1",
    nowMs: NOW,
  });
}

describe("verifyIdToken", () => {
  it("accepts a valid RS256 and ES256 token and returns the verified identity", async () => {
    for (const alg of ["RS256", "ES256"] as const) {
      const key = makeSigningKey(alg);
      assert.deepEqual(await verify(key, claims()), {
        issuer: "https://auth.openai.com",
        subject: "sub_1",
        email: "a@example.com",
      });
    }
  });

  it("rejects a token signed by a key the issuer does not publish", async () => {
    const attacker = makeSigningKey("RS256", "key-1");
    const published = makeSigningKey("RS256", "key-1");
    await assert.rejects(verify(attacker, claims(), [published]), /signature/);
  });

  it("rejects a tampered payload", async () => {
    const key = makeSigningKey();
    const [head, , signature] = signJwt(key, claims()).split(".");
    const forged = Buffer.from(JSON.stringify(claims({ sub: "sub_admin" }))).toString("base64url");
    await assert.rejects(
      verifyIdToken({ fetchFn: jwksFetch(key), discovery, idToken: `${head}.${forged}.${signature}`, audience: "oaiapp_1", nonce: "n1", nowMs: NOW }),
      /signature/,
    );
  });

  it("checks issuer, audience, expiry, nonce and subject", async () => {
    const key = makeSigningKey();
    await assert.rejects(verify(key, claims({ iss: "https://evil.example" })), /issuer/);
    await assert.rejects(verify(key, claims({ aud: "oaiapp_other" })), /audience/);
    await assert.rejects(verify(key, claims({ exp: NOW / 1000 - 3600 })), /expired/);
    await assert.rejects(verify(key, claims({ nonce: "other" })), /nonce/);
    await assert.rejects(verify(key, claims({ sub: "" })), /subject/);
  });

  it("accepts an audience list that contains the client", async () => {
    const key = makeSigningKey();
    await verify(key, claims({ aud: ["x", "oaiapp_1"] }));
  });

  it("refuses unsigned and unsupported algorithms", async () => {
    const key = makeSigningKey();
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims())).toString("base64url")}.`;
    await assert.rejects(
      verifyIdToken({ fetchFn: jwksFetch(key), discovery, idToken: none, audience: "oaiapp_1", nonce: "n1", nowMs: NOW }),
      /malformed|algorithm/,
    );
    await assert.rejects(
      verifyIdToken({ fetchFn: jwksFetch(key), discovery, idToken: "not-a-jwt", audience: "oaiapp_1", nonce: "n1", nowMs: NOW }),
      /malformed/,
    );
  });
});

describe("fetchDiscovery", () => {
  it("reads the JWKS and revocation endpoints and checks the issuer", async () => {
    const ok = (async () =>
      Response.json({
        issuer: "https://auth.openai.com",
        jwks_uri: "https://auth.openai.com/jwks",
        revocation_endpoint: "https://auth.openai.com/revoke",
      })) as unknown as typeof fetch;
    assert.deepEqual(await fetchDiscovery(ok), {
      jwksUri: "https://auth.openai.com/jwks",
      revocationEndpoint: "https://auth.openai.com/revoke",
    });
    const wrong = (async () => Response.json({ issuer: "https://evil.example", jwks_uri: "x" })) as unknown as typeof fetch;
    await assert.rejects(fetchDiscovery(wrong), /not usable/);
  });
});
