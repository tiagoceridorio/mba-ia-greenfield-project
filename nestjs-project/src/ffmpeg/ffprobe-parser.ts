export interface ProbeResult {
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  video_codec: string | null;
  /** `null` when the file has no audio stream. */
  audio_codec: string | null;
  container_format: string | null;
  /** Bits per second. */
  bitrate: number | null;
}

/** `ffprobe` output could not be read, or the file has no video stream. */
export class ProbeParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProbeParseError';
  }
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  bit_rate?: string;
}

interface FfprobeFormat {
  format_name?: string;
  duration?: string;
  bit_rate?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

function toNumber(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toPositiveInteger(value: unknown): number | null {
  const parsed = toNumber(value);
  return parsed !== null && parsed > 0 ? Math.round(parsed) : null;
}

function toText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function parseJson(stdout: string): FfprobeOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new ProbeParseError('ffprobe output is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ProbeParseError('ffprobe output is not a JSON object');
  }
  return parsed as FfprobeOutput;
}

/**
 * Converts `ffprobe -print_format json -show_format -show_streams` output
 * into a typed result. Uses the first video and the first audio stream.
 */
export function parseProbeOutput(stdout: string): ProbeResult {
  const output = parseJson(stdout);
  const streams = Array.isArray(output.streams) ? output.streams : [];
  const format = output.format ?? {};

  const video = streams.find((stream) => stream.codec_type === 'video');
  if (!video) {
    throw new ProbeParseError('no video stream found');
  }
  const audio = streams.find((stream) => stream.codec_type === 'audio');

  const duration = toNumber(format.duration) ?? toNumber(video.duration);

  return {
    duration_seconds: duration !== null && duration >= 0 ? duration : null,
    width: toPositiveInteger(video.width),
    height: toPositiveInteger(video.height),
    video_codec: toText(video.codec_name),
    audio_codec: audio ? toText(audio.codec_name) : null,
    container_format: toText(format.format_name),
    bitrate:
      toPositiveInteger(format.bit_rate) ?? toPositiveInteger(video.bit_rate),
  };
}
