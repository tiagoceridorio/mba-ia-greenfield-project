import {
  isPlaybackCompatible,
  thumbnailOffsetSeconds,
} from './playback-policy';

describe('playback-policy', () => {
  describe('isPlaybackCompatible', () => {
    it.each([
      ['h264', 'aac'],
      ['h264', 'mp3'],
      ['h264', null],
    ])('should accept video %s with audio %s', (video_codec, audio_codec) => {
      expect(isPlaybackCompatible({ video_codec, audio_codec })).toBe(true);
    });

    it.each([
      ['vp9', 'opus'],
      ['hevc', 'aac'],
      ['vp9', null],
      ['h264', 'opus'],
      ['h264', 'ac3'],
      [null, 'aac'],
      [null, null],
    ])('should reject video %s with audio %s', (video_codec, audio_codec) => {
      expect(isPlaybackCompatible({ video_codec, audio_codec })).toBe(false);
    });
  });

  describe('thumbnailOffsetSeconds', () => {
    it('should cap the offset at 1 second for long videos', () => {
      expect(thumbnailOffsetSeconds(3600)).toBe(1);
      expect(thumbnailOffsetSeconds(2)).toBe(1);
    });

    it('should use half the duration for videos shorter than 2 seconds', () => {
      expect(thumbnailOffsetSeconds(1.5)).toBe(0.75);
      expect(thumbnailOffsetSeconds(0.04)).toBe(0.02);
    });

    it('should fall back to the first frame when the duration is unknown', () => {
      expect(thumbnailOffsetSeconds(null)).toBe(0);
    });

    it('should fall back to the first frame for zero or invalid durations', () => {
      expect(thumbnailOffsetSeconds(0)).toBe(0);
      expect(thumbnailOffsetSeconds(-5)).toBe(0);
      expect(thumbnailOffsetSeconds(Number.NaN)).toBe(0);
      expect(thumbnailOffsetSeconds(Number.POSITIVE_INFINITY)).toBe(0);
    });
  });
});
