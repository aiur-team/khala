import { createHmac } from 'node:crypto';
import { safeEqual } from '../auth/csrf';

/** Proof that a signed-in member switched Debug on for `link`; it stands in for their join confirmation. */
export const DEBUG_GRANT_TTL_MS = 10 * 60_000;
const sign = (secret: string, link: string, expires: string) =>
  createHmac('sha256', secret).update(`khala-debug-join-v1\0${expires}\0${link}`).digest('base64url');

export function debugGrant(secret: string, link: string, now: number): string {
  const expires = String(now + DEBUG_GRANT_TTL_MS);
  return `${expires}.${sign(secret, link, expires)}`;
}
export function debugGrantValid(secret: string, link: string, grant: string | null, now: number): boolean {
  const match = /^(\d{13})\.([A-Za-z0-9_-]{43})$/u.exec(grant ?? '');
  return match !== null && now < Number(match[1]) && safeEqual(sign(secret, link, match[1]!), match[2]!);
}
