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

export const VIDEO_PROCESSING_FAILURE_REASONS = {
  SIZE_EXCEEDED: 'SIZE_EXCEEDED',
  PROBE_FAILED: 'PROBE_FAILED',
  PROCESSING_TIMEOUT: 'PROCESSING_TIMEOUT',
  RETRIES_EXHAUSTED: 'RETRIES_EXHAUSTED',
} as const;
