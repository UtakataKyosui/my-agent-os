// ID-token validation and OpenID discovery. The signature is checked against the JWKS the issuer
// publishes; the issuer, the audience (the issued client ID), the expiry and the nonce saved for
// this attempt must all match before the identity is trusted.

import { createPublicKey, verify, type webcrypto } from "node:crypto";
import { ISSUER, OPENID_CONFIGURATION_URL } from "./constants.ts";
import { ChatGptPlanError } from "./errors.ts";
import type { FetchFn } from "./oauth.ts";

export interface Discovery {
  jwksUri: string;
  revocationEndpoint: string | undefined;
}

async function getJson(fetchFn: FetchFn, url: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchFn(url, { headers: { accept: "application/json" } });
  } catch (error) {
    throw new ChatGptPlanError("network_error", "Could not reach the issuer.", {
      recovery: "retry_later",
      cause: error,
    });
  }
  if (!response.ok) {
    throw new ChatGptPlanError(
      "discovery_failed",
      `The issuer's metadata could not be read (HTTP ${response.status}).`,
      { recovery: response.status >= 500 ? "retry_later" : "stop", status: response.status },
    );
  }
  return (await response.json()) as Record<string, unknown>;
}

export async function fetchDiscovery(fetchFn: FetchFn): Promise<Discovery> {
  const document = await getJson(fetchFn, OPENID_CONFIGURATION_URL);
  if (document.issuer !== ISSUER || typeof document.jwks_uri !== "string") {
    throw new ChatGptPlanError("discovery_invalid", "The issuer's metadata is not usable.", {
      recovery: "stop",
    });
  }
  return {
    jwksUri: document.jwks_uri,
    revocationEndpoint:
      typeof document.revocation_endpoint === "string" ? document.revocation_endpoint : undefined,
  };
}

export interface IdentityClaims {
  issuer: string;
  subject: string;
  email: string | undefined;
}

function invalid(detail: string): ChatGptPlanError {
  return new ChatGptPlanError(
    "invalid_id_token",
    `ChatGPT did not return a verifiable identity (${detail}). Please try signing in again.`,
    { recovery: "sign_in_again" },
  );
}

/** Verifies an ID token (RS256 or ES256) and returns the identity it asserts. */
export async function verifyIdToken(options: {
  fetchFn: FetchFn;
  discovery: Discovery;
  idToken: string;
  audience: string;
  nonce: string;
  nowMs: number;
}): Promise<IdentityClaims> {
  const [encodedHeader, encodedPayload, encodedSignature, ...rest] = options.idToken.split(".");
  if (!encodedHeader || !encodedPayload || !encodedSignature || rest.length > 0) {
    throw invalid("malformed");
  }
  let header: { alg?: unknown; kid?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    throw invalid("malformed");
  }
  if (header.alg !== "RS256" && header.alg !== "ES256") throw invalid("unsupported algorithm");

  const jwks = (await getJson(options.fetchFn, options.discovery.jwksUri)).keys;
  const keyType = header.alg === "RS256" ? "RSA" : "EC";
  const candidates = (Array.isArray(jwks) ? (jwks as (webcrypto.JsonWebKey & { kid?: string })[]) : []).filter(
    key => key.kty === keyType && (header.kid === undefined || key.kid === header.kid),
  );
  const signed = Buffer.from(`${encodedHeader}.${encodedPayload}`);
  const signature = Buffer.from(encodedSignature, "base64url");
  const verified = candidates.some(jwk => {
    try {
      // `dsaEncoding` only matters for ES256, whose JWS signature is the raw r||s pair.
      return verify(
        "sha256",
        signed,
        { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
        signature,
      );
    } catch {
      return false;
    }
  });
  if (!verified) throw invalid("signature");

  if (payload.iss !== ISSUER) throw invalid("issuer");
  const audience = payload.aud;
  if (audience !== options.audience && !(Array.isArray(audience) && audience.includes(options.audience))) {
    throw invalid("audience");
  }
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= options.nowMs - 60_000) {
    throw invalid("expired");
  }
  if (payload.nonce !== options.nonce) throw invalid("nonce");
  if (typeof payload.sub !== "string" || payload.sub === "") throw invalid("subject");
  return {
    issuer: ISSUER,
    subject: payload.sub,
    email: typeof payload.email === "string" ? payload.email : undefined,
  };
}
