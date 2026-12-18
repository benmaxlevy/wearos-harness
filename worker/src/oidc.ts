import { sha256Hex, timingSafeEqual } from "./auth";
import type { GoogleTokenResponse } from "./types/auth";
import type { Env } from "./types/env";
import type {
  GoogleIdTokenClaims,
  GoogleJwk,
  GoogleJwksResponse,
  JwtHeader,
  VerifiedGoogleIdentity,
} from "./types/setup";
import { fetchJson, UpstreamError } from "./utils/http";

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const JWKS_CACHE_KEY = "cache:google:oidc:jwks";
const JWKS_CACHE_TTL_SECONDS = 300;
const VALID_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

/** Error thrown when an OIDC ID token fails structural, cryptographic, or claim verification. */
export class OidcVerificationError extends Error {
  constructor(
    public readonly status: 400 | 403,
    message: string,
  ) {
    super(message);
    this.name = "OidcVerificationError";
  }
}

function decodeBase64Url(segment: string): Uint8Array<ArrayBuffer> {
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new OidcVerificationError(400, "Malformed ID token segment");
  }
  const base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new OidcVerificationError(400, "Invalid base64url in ID token");
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJsonSegment<T>(segment: string): T {
  const bytes = decodeBase64Url(segment);
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    throw new OidcVerificationError(400, "Invalid JSON in ID token");
  }
}

function findMatchingJwk(jwks: GoogleJwksResponse | null, kid: string): GoogleJwk | undefined {
  if (!jwks || !Array.isArray(jwks.keys)) return undefined;
  return jwks.keys.find(
    (key) =>
      key &&
      key.kty === "RSA" &&
      key.kid === kid &&
      (!key.alg || key.alg === "RS256") &&
      typeof key.n === "string" &&
      typeof key.e === "string",
  );
}

async function resolveSigningJwk(env: Env, kid: string): Promise<GoogleJwk> {
  const cached = env.PIPELINE_KV
    ? await env.PIPELINE_KV.get<GoogleJwksResponse>(JWKS_CACHE_KEY, "json")
    : null;
  const cachedKey = findMatchingJwk(cached, kid);
  if (cachedKey) return cachedKey;

  const fresh = await fetchJson<GoogleJwksResponse>(GOOGLE_JWKS_URL, undefined, "google_oidc");
  if (!fresh || !Array.isArray(fresh.keys)) {
    throw new UpstreamError(502, "google_oidc");
  }
  if (env.PIPELINE_KV) {
    await env.PIPELINE_KV.put(JWKS_CACHE_KEY, JSON.stringify(fresh), {
      expirationTtl: JWKS_CACHE_TTL_SECONDS,
    });
  }
  const freshKey = findMatchingJwk(fresh, kid);
  if (!freshKey) {
    throw new OidcVerificationError(400, "Unrecognized ID token signing key");
  }
  return freshKey;
}

function matchesAudience(aud: string | string[] | undefined, clientId: string): boolean {
  if (!clientId) return false;
  if (typeof aud === "string") return timingSafeEqual(aud, clientId);
  if (Array.isArray(aud)) {
    return aud.some((entry) => typeof entry === "string" && timingSafeEqual(entry, clientId));
  }
  return false;
}

/** Exchanges an OIDC sign-in authorization code at Google's token endpoint (no integration scopes or token storage). */
export async function exchangeGoogleSignInCode(
  env: Env,
  code: string,
  redirectUri: string,
): Promise<GoogleTokenResponse> {
  const token = await fetchJson<GoogleTokenResponse>(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
      }),
    },
    "google_oidc",
  );
  if (
    !token ||
    typeof token.access_token !== "string" ||
    !token.access_token ||
    typeof token.expires_in !== "number" ||
    !Number.isFinite(token.expires_in) ||
    token.expires_in <= 0
  ) {
    throw new UpstreamError(502, "google_oidc");
  }
  return token;
}

/** Verifies a Google OIDC ID token's RS256 signature, issuer, audience, expiry, subject, and nonce hash. */
export async function verifyGoogleIdToken(
  env: Env,
  idToken: string,
  expectedNonceHash: string,
): Promise<VerifiedGoogleIdentity> {
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new OidcVerificationError(400, "Malformed ID token");
  }
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  const header = decodeJsonSegment<JwtHeader>(headerB64);
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw new OidcVerificationError(400, "Unsupported ID token algorithm or missing key ID");
  }

  const jwk = await resolveSigningJwk(env, header.kid);
  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk as JsonWebKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    throw new OidcVerificationError(400, "Invalid JWK for ID token verification");
  }

  const signature = decodeBase64Url(signatureB64);
  const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signatureValid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signature,
    signedData,
  );
  if (!signatureValid) {
    throw new OidcVerificationError(400, "Invalid ID token signature");
  }

  const claims = decodeJsonSegment<GoogleIdTokenClaims>(payloadB64);
  if (typeof claims.iss !== "string" || !VALID_ISSUERS.has(claims.iss)) {
    throw new OidcVerificationError(400, "Invalid ID token issuer");
  }
  if (!matchesAudience(claims.aud, env.GOOGLE_CLIENT_ID)) {
    throw new OidcVerificationError(400, "Invalid ID token audience");
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= nowSeconds) {
    throw new OidcVerificationError(400, "Expired ID token");
  }
  if (typeof claims.sub !== "string" || !claims.sub.trim()) {
    throw new OidcVerificationError(400, "Missing ID token subject");
  }
  if (typeof claims.nonce !== "string" || !claims.nonce) {
    throw new OidcVerificationError(400, "Missing ID token nonce");
  }
  const actualNonceHash = await sha256Hex(claims.nonce);
  if (!timingSafeEqual(actualNonceHash, expectedNonceHash)) {
    throw new OidcVerificationError(400, "ID token nonce mismatch");
  }

  return {
    sub: claims.sub.trim(),
    email: typeof claims.email === "string" && claims.email.trim() ? claims.email.trim() : null,
    emailVerified: claims.email_verified === true,
  };
}
