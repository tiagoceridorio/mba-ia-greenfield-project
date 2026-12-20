import { parseProbeOutput, ProbeParseError } from './ffprobe-parser';

const videoStream = {
  index: 0,
  codec_name: 'h264',
  codec_type: 'video',
  width: 320,
  height: 240,
  duration: '3.000000',
  bit_rate: '150000',
};

const audioStream = {
  index: 1,
  codec_name: 'aac',
  codec_type: 'audio',
  sample_rate: '44100',
  duration: '3.000000',
};

const format = {
  format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
  duration: '3.021000',
  bit_rate: '210431',
};

function ffprobeJson(streams: object[], fmt: object = format): string {
  return JSON.stringify({ streams, format: fmt });
}

describe('parseProbeOutput', () => {
  it('should read metadata of a video with audio', () => {
    const result = parseProbeOutput(ffprobeJson([videoStream, audioStream]));

    expect(result).toEqual({
      duration_seconds: 3.021,
      width: 320,
      height: 240,
      video_codec: 'h264',
      audio_codec: 'aac',
      container_format: 'mov,mp4,m4a,3gp,3g2,mj2',
      bitrate: 210431,
    });
  });

  it('should return a null audio codec when there is no audio stream', () => {
    const result = parseProbeOutput(ffprobeJson([videoStream]));

    expect(result.audio_codec).toBeNull();
    expect(result.video_codec).toBe('h264');
  });

  it('should use the first video stream when the audio stream comes first', () => {
    const result = parseProbeOutput(ffprobeJson([audioStream, videoStream]));

    expect(result.video_codec).toBe('h264');
    expect(result.audio_codec).toBe('aac');
  });

  it('should throw ProbeParseError when there is no video stream', () => {
    expect(() => parseProbeOutput(ffprobeJson([audioStream]))).toThrow(
      ProbeParseError,
    );
  });

  it('should throw ProbeParseError when there are no streams at all', () => {
    expect(() => parseProbeOutput(JSON.stringify({ format }))).toThrow(
      ProbeParseError,
    );
  });

  it('should throw ProbeParseError when the output is not JSON', () => {
    expect(() => parseProbeOutput('Invalid data found')).toThrow(
      ProbeParseError,
    );
  });

  it('should fall back to the stream duration and bitrate when the format lacks them', () => {
    const result = parseProbeOutput(
      ffprobeJson([videoStream], { format_name: 'matroska,webm' }),
    );

    expect(result.duration_seconds).toBe(3);
    expect(result.bitrate).toBe(150000);
    expect(result.container_format).toBe('matroska,webm');
  });

  it('should return nulls for missing or unreadable fields', () => {
    const result = parseProbeOutput(
      ffprobeJson([{ codec_type: 'video' }], {
        duration: 'N/A',
        bit_rate: '',
      }),
    );

    expect(result).toEqual({
      duration_seconds: null,
      width: null,
      height: null,
      video_codec: null,
      audio_codec: null,
      container_format: null,
      bitrate: null,
    });
  });
});
