async function sha256(value: string): Promise<ArrayBuffer> {
  const bytes = new TextEncoder().encode(value);
  return crypto.subtle.digest("SHA-256", bytes);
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
