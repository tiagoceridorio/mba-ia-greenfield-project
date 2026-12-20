/** Every object of a video lives under `videos/{id}/`. */
export const VIDEO_STORAGE_PREFIX = 'videos/';

export function originalObjectKey(videoId: string): string {
  return `${VIDEO_STORAGE_PREFIX}${videoId}/original`;
}

/** Faststart rendition; exists only when the original plays in browsers. */
export function playbackObjectKey(videoId: string): string {
  return `${VIDEO_STORAGE_PREFIX}${videoId}/playback.mp4`;
}

export function thumbnailObjectKey(videoId: string): string {
  return `${VIDEO_STORAGE_PREFIX}${videoId}/thumbnail.jpg`;
}

/** Shape of a video slug: 11 URL-safe characters (see `slug.util.ts`). */
export const VIDEO_SLUG_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/** Attempts to insert a draft before giving up on slug collisions. */
export const SLUG_MAX_ATTEMPTS = 5;

export const VIDEO_FAILURE_REASONS = {
  SIZE_MISMATCH: 'SIZE_MISMATCH',
} as const;
