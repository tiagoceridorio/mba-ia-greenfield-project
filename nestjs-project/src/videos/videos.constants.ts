/**
 * Upload ceiling: 10 GiB, fixed by the challenge requirement ("até 10GB") and
 * not configurable. Used by the DTO, by the 10000-part rule of the part size
 * (`env.validation.ts`) and by the worker; the `CreateVideos` migration also
 * enforces it in the database with `CHK_videos_declared_size_bytes`.
 */
export const VIDEO_MAX_SIZE_BYTES = 10737418240;

/**
 * Rate limit of every `/videos` route, per client and per route (the throttler
 * keys by controller, handler and client). A 10 GB upload signs 160 parts of
 * 64 MiB in a row, far above the global 10/min that protects the auth routes.
 */
export const VIDEOS_THROTTLE = {
  LIMIT: 600,
  TTL_MS: 60_000,
} as const;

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

/**
 * Deadline of each storage request made while the video row is locked
 * (`completeUpload`, `abortUpload`). A hung storage would otherwise keep the
 * pool connection and the row lock forever; past it the request is aborted,
 * the transaction rolls back and the client gets `503 STORAGE_TIMEOUT`.
 */
export const STORAGE_REQUEST_TIMEOUT_MS = 30_000;

/**
 * `lock_timeout` of the transactions that lock the video row. A second
 * complete/cancel waits at most this long for the first one, then answers
 * `409 UPLOAD_IN_PROGRESS`. It is a PostgreSQL interval literal: `SET` takes
 * no bind parameters.
 */
export const VIDEO_ROW_LOCK_TIMEOUT = '10s';

/**
 * How long `upload/complete` waits for the `process-video` job to be added.
 * With Valkey down, the BullMQ producer keeps the command in the ioredis
 * offline queue for minutes (`maxRetriesPerRequest` 20 reconnections); the
 * video is already committed in `processando`, so the request answers after
 * this bound and the sweeper enqueues the missing job (TD-08).
 */
export const VIDEO_ENQUEUE_TIMEOUT_MS = 3_000;

export const VIDEO_FAILURE_REASONS = {
  SIZE_MISMATCH: 'SIZE_MISMATCH',
} as const;
