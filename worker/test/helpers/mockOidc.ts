import type { GoogleIdTokenClaims, GoogleJwk } from "../../src/types/setup";

function encodeBase64Url(input: Uint8Array | string): string {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function createMockOidcSigner(kid = "test-key-1") {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const exported = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  const publicJwk: GoogleJwk = {
    kty: exported.kty ?? "RSA",
    n: exported.n,
    e: exported.e,
    kid,
    alg: "RS256",
    use: "sig",
  };

  async function signIdToken(
    claims: GoogleIdTokenClaims,
    overrides?: { kid?: string; alg?: string },
  ): Promise<string> {
    const header = encodeBase64Url(
      JSON.stringify({
        alg: overrides?.alg ?? "RS256",
        kid: overrides?.kid ?? kid,
        typ: "JWT",
      }),
    );
    const payload = encodeBase64Url(JSON.stringify(claims));
    const signingInput = new TextEncoder().encode(`${header}.${payload}`);
    const sigBuffer = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      signingInput,
    );
    const signature = encodeBase64Url(new Uint8Array(sigBuffer));
    return `${header}.${payload}.${signature}`;
  }

  return {
    kid,
    publicJwk,
    jwksResponse: () => Response.json({ keys: [publicJwk] }),
    signIdToken,
  };
}
