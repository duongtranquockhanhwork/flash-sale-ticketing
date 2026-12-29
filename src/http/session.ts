import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.ts';

/**
 * Anonymous buyer identity: a random id plus an HMAC, so that nobody can act as
 * another buyer by guessing or editing the id. Real sign-in is out of scope.
 */
export function issueToken(secret: string, userId: string = randomUUID()): string {
  return `${userId}.${sign(secret, userId)}`;
}

export function verifyToken(secret: string, header: string | undefined): string {
  const [userId, signature] = header?.replace(/^Bearer /, '').split('.') ?? [];
  if (userId && signature) {
    const expected = Buffer.from(sign(secret, userId));
    const actual = Buffer.from(signature);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return userId;
  }
  throw new AppError(401, 'UNAUTHENTICATED', 'Missing or invalid buyer token');
}

function sign(secret: string, userId: string): string {
  return createHmac('sha256', secret).update(userId).digest('base64url');
}
