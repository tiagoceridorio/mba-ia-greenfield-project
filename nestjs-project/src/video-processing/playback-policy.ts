import type { ProbeResult } from '../ffmpeg/ffprobe-parser';
import {
  PLAYBACK_AUDIO_CODECS,
  PLAYBACK_VIDEO_CODECS,
  THUMBNAIL_MAX_OFFSET_SECONDS,
} from './video-processing.constants';

/**
 * Whether the original can be remuxed (no re-encode) into a browser-playable
 * MP4. An incompatible codec is not an error: the original is served as is.
 */
export function isPlaybackCompatible(
  probe: Pick<ProbeResult, 'video_codec' | 'audio_codec'>,
): boolean {
  return (
    probe.video_codec !== null &&
    PLAYBACK_VIDEO_CODECS.has(probe.video_codec) &&
    PLAYBACK_AUDIO_CODECS.has(probe.audio_codec)
  );
}

/**
 * `min(1, duration / 2)`, so short videos still get a frame inside them.
 * Unknown duration falls back to the first frame: seeking past the end of the
 * input would produce no frame at all.
 */
export function thumbnailOffsetSeconds(duration: number | null): number {
  if (duration === null || !Number.isFinite(duration) || duration <= 0) {
    return 0;
  }
  return Math.min(THUMBNAIL_MAX_OFFSET_SECONDS, duration / 2);
}
