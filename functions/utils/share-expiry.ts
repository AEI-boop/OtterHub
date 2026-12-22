/** True when an optional absolute millisecond expiry has passed. */
export function isShareExpired(
  expiresAt: number | undefined,
  now: number
): boolean {
  return expiresAt !== undefined && expiresAt <= now;
}

/**
 * KV expirationTtl requires at least 60 seconds. Return null when a write would
 * extend a share that is closer than that minimum; undefined means no expiry.
 */
export function getShareExpirationTtl(
  expiresAt: number | undefined,
  now: number
): number | undefined | null {
  if (expiresAt === undefined) return undefined;
  const remainingMs = expiresAt - now;
  if (remainingMs < 60_000) return null;
  return Math.floor(remainingMs / 1000);
}
