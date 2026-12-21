/** Codecs a browser plays inside an MP4 container (phase-03-videos/TD-07). */
export const PLAYBACK_VIDEO_CODECS: ReadonlySet<string> = new Set(['h264']);
/** `null` = no audio stream, which plays fine. */
export const PLAYBACK_AUDIO_CODECS: ReadonlySet<string | null> = new Set([
  'aac',
  'mp3',
  null,
]);

/** Upper bound of the thumbnail frame offset, in seconds. */
export const THUMBNAIL_MAX_OFFSET_SECONDS = 1;

export const PLAYBACK_MIME_TYPE = 'video/mp4';
export const THUMBNAIL_MIME_TYPE = 'image/jpeg';

/** Local file names inside the scratch directory of one attempt. */
export const SCRATCH_FILES = {
  PLAYBACK: 'playback.mp4',
  THUMBNAIL: 'thumbnail.jpg',
} as const;

/**
 * Grace after `processing_started_at` before the sweeper enqueues a video in
 * `processando` that has no job at all (an enqueue lost with Valkey down,
 * TD-08). Keeps it from racing a `complete` that has just enqueued.
 */
export const VIDEO_MISSING_JOB_GRACE_MS = 2 * 60_000;

/**
 * Wait before the next delivery of a job that hit a transient infrastructure
 * error (Postgres or storage unreachable). The job is moved back to `delayed`
 * without spending an attempt (TD-08), so a short outage is not an `erro`.
 */
export const VIDEO_PROCESSING_INFRA_RETRY_DELAY_MS = 15_000;

/** Wait before calling `Worker.run()` again after it rejected. */
export const VIDEO_WORKER_RESTART_DELAY_MS = 5_000;

export const VIDEO_PROCESSING_FAILURE_REASONS = {
  SIZE_EXCEEDED: 'SIZE_EXCEEDED',
  PROBE_FAILED: 'PROBE_FAILED',
  PROCESSING_TIMEOUT: 'PROCESSING_TIMEOUT',
  RETRIES_EXHAUSTED: 'RETRIES_EXHAUSTED',
} as const;
