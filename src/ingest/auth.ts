async function sha256(value: string): Promise<ArrayBuffer> {
  const bytes = new TextEncoder().encode(value);
  return crypto.subtle.digest("SHA-256", bytes);
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await sha256(value));
  let hex = "";
  for (let i = 0; i < digest.length; i++) {
    hex += digest[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export async function verifyIngestToken(
  authHeader: string | undefined,
  expectedSecret: string | undefined,
): Promise<boolean> {
  if (!expectedSecret || expectedSecret.length === 0 || !authHeader) {
    return false;
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const providedToken = match?.[1]?.trim();
  if (!providedToken) {
    return false;
  }

  const [providedHash, expectedHash] = await Promise.all([
    sha256(providedToken),
    sha256(expectedSecret),
  ]);

  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

export async function verifyAdminToken(
  authHeader: string | undefined,
  env: { ADMIN_API_KEY?: string; INGEST_SECRET?: string },
): Promise<boolean> {
  const adminKey = env.ADMIN_API_KEY?.trim();
  const secret = adminKey && adminKey.length > 0 ? adminKey : env.INGEST_SECRET;
  return verifyIngestToken(authHeader, secret);
}
