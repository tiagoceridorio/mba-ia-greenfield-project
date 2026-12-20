import { Injectable } from '@nestjs/common';
import {
  FFMPEG_BINARY,
  FFMPEG_GLOBAL_ARGS,
  FFPROBE_ARGS,
  FFPROBE_BINARY,
  THUMBNAIL_JPEG_QUALITY,
  THUMBNAIL_SCALE_FILTER,
} from './ffmpeg.constants';
import { parseProbeOutput, type ProbeResult } from './ffprobe-parser';
import { runProcess } from './process-runner';

/**
 * Typed wrapper over the `ffprobe`/`ffmpeg` binaries. Inputs are read by URL
 * (HTTP Range), outputs go to local files.
 */
@Injectable()
export class FfmpegService {
  async probe(inputUrl: string, signal: AbortSignal): Promise<ProbeResult> {
    const { stdout } = await runProcess(
      FFPROBE_BINARY,
      [...FFPROBE_ARGS, inputUrl],
      { signal },
    );
    return parseProbeOutput(stdout);
  }

  /** `-ss` before `-i` makes ffmpeg seek in the input, reading only the needed ranges. */
  async extractThumbnail(
    inputUrl: string,
    atSeconds: number,
    outputPath: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!Number.isFinite(atSeconds) || atSeconds < 0) {
      throw new RangeError(`invalid thumbnail offset: ${atSeconds}`);
    }
    await runProcess(
      FFMPEG_BINARY,
      [
        ...FFMPEG_GLOBAL_ARGS,
        '-ss',
        atSeconds.toFixed(3),
        '-i',
        inputUrl,
        '-frames:v',
        '1',
        '-vf',
        THUMBNAIL_SCALE_FILTER,
        '-q:v',
        THUMBNAIL_JPEG_QUALITY,
        '-y',
        outputPath,
      ],
      { signal },
    );
  }

  /** `+faststart` needs a seekable output, so it writes to a local file, not a pipe. */
  async remuxFaststart(
    inputUrl: string,
    outputPath: string,
    signal: AbortSignal,
  ): Promise<void> {
    await runProcess(
      FFMPEG_BINARY,
      [
        ...FFMPEG_GLOBAL_ARGS,
        '-i',
        inputUrl,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        '-y',
        outputPath,
      ],
      { signal },
    );
  }
}
