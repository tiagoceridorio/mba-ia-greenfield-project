import { randomBytes } from 'crypto';

/** 8 random bytes in base64url = 11 characters from `[A-Za-z0-9_-]`. */
const SLUG_RANDOM_BYTES = 8;

/**
 * Generates the public, unguessable code that identifies a video in its URL.
 * Uniqueness is enforced by the `slug` UNIQUE constraint; callers retry on a
 * collision.
 */
export function generateSlug(): string {
  return randomBytes(SLUG_RANDOM_BYTES).toString('base64url');
}
