/** Every object of a video lives under `videos/{id}/`. */
export const VIDEO_STORAGE_PREFIX = 'videos/';

export function originalObjectKey(videoId: string): string {
  return `${VIDEO_STORAGE_PREFIX}${videoId}/original`;
}

/** Attempts to insert a draft before giving up on slug collisions. */
export const SLUG_MAX_ATTEMPTS = 5;

export const VIDEO_FAILURE_REASONS = {
  SIZE_MISMATCH: 'SIZE_MISMATCH',
} as const;
