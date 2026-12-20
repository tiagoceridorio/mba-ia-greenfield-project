export const FFMPEG_BINARY = 'ffmpeg';
export const FFPROBE_BINARY = 'ffprobe';

/** How many trailing stderr lines a failed process keeps for diagnosis. */
export const STDERR_TAIL_LINES = 20;

/** Upper bound of stderr bytes buffered while the process runs. */
export const STDERR_BUFFER_BYTES = 64 * 1024;

/** `ffprobe` options that print format and streams as JSON. */
export const FFPROBE_ARGS = [
  '-v',
  'error',
  '-print_format',
  'json',
  '-show_format',
  '-show_streams',
] as const;

/** Global `ffmpeg` options: no stdin, only errors on stderr. */
export const FFMPEG_GLOBAL_ARGS = [
  '-nostdin',
  '-hide_banner',
  '-v',
  'error',
] as const;

export const THUMBNAIL_SCALE_FILTER = 'scale=1280:-2';
export const THUMBNAIL_JPEG_QUALITY = '3';
