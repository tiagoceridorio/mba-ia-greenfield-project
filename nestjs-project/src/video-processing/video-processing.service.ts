import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { readFile } from 'fs/promises';
import { join } from 'path';
import type { Repository } from 'typeorm';
import { FfmpegService } from '../ffmpeg/ffmpeg.service';
import { ProbeParseError, type ProbeResult } from '../ffmpeg/ffprobe-parser';
import { ProcessFailedError } from '../ffmpeg/process-runner';
import { StorageService } from '../storage/storage.service';
import {
  MAX_VIDEO_SIZE_BYTES,
  Video,
  VideoStatus,
} from '../videos/entities/video.entity';
import {
  playbackObjectKey,
  thumbnailObjectKey,
} from '../videos/videos.constants';
import {
  isPlaybackCompatible,
  thumbnailOffsetSeconds,
} from './playback-policy';
import { ScratchDirectory } from './scratch-directory';
import {
  PLAYBACK_MIME_TYPE,
  SCRATCH_FILES,
  THUMBNAIL_MIME_TYPE,
  VIDEO_PROCESSING_FAILURE_REASONS,
} from './video-processing.constants';
import {
  VideoProcessingFailure,
  type VideoProcessingFailureReason,
} from './video-processing.failure';

interface PlaybackOutcome {
  playback_key: string | null;
  playback_compatible: boolean;
  mime_type: string | null;
}

/**
 * Turns an uploaded video in `processando` into `pronto`: real size check,
 * metadata, faststart rendition (when the codecs allow it) and thumbnail.
 * Safe to run more than once for the same video (phase-03-videos/TD-08).
 */
@Injectable()
export class VideoProcessingService {
  private readonly logger = new Logger(VideoProcessingService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    private readonly ffmpeg: FfmpegService,
    private readonly scratchDirectory: ScratchDirectory,
  ) {}

  /**
   * Throws `VideoProcessingFailure` when the file cannot be processed; any
   * other error is transient. Writing `erro` is the consumer's job.
   */
  async process(
    videoId: string,
    attemptsMade: number,
    signal: AbortSignal,
  ): Promise<void> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video || video.status !== VideoStatus.PROCESSANDO) {
      this.logger.log(
        `skipping video ${videoId}: status is ${video?.status ?? 'missing'}`,
      );
      return;
    }

    const scratch = await this.scratchDirectory.create(videoId, attemptsMade);
    try {
      const head = await this.storage.headObject(video.original_key);
      if (head.contentLength > MAX_VIDEO_SIZE_BYTES) {
        throw new VideoProcessingFailure(
          VIDEO_PROCESSING_FAILURE_REASONS.SIZE_EXCEEDED,
        );
      }

      const inputUrl = await this.storage.presignInternalGet(
        video.original_key,
      );
      const probe = await this.probe(inputUrl, signal);

      const playback = isPlaybackCompatible(probe)
        ? await this.createPlayback(videoId, inputUrl, scratch, signal)
        : {
            playback_key: null,
            playback_compatible: false,
            mime_type: head.contentType ?? null,
          };

      const thumbnailKey = await this.createThumbnail(
        videoId,
        inputUrl,
        probe.duration_seconds,
        scratch,
        signal,
      );

      await this.videoRepository.update(
        { id: videoId, status: VideoStatus.PROCESSANDO },
        {
          status: VideoStatus.PRONTO,
          duration_seconds: probe.duration_seconds,
          width: probe.width,
          height: probe.height,
          video_codec: probe.video_codec,
          audio_codec: probe.audio_codec,
          container_format: probe.container_format,
          bitrate: probe.bitrate,
          size_bytes: head.contentLength,
          thumbnail_key: thumbnailKey,
          failure_reason: null,
          ...playback,
        },
      );
    } finally {
      await this.scratchDirectory.remove(scratch);
    }
  }

  /**
   * Final failure of the processing job (TD-08/TD-09): `processando` → `erro`
   * with the reason. A video that already left `processando` is not touched.
   */
  async markFailed(
    videoId: string,
    reason: VideoProcessingFailureReason,
  ): Promise<void> {
    await this.videoRepository.update(
      { id: videoId, status: VideoStatus.PROCESSANDO },
      { status: VideoStatus.ERRO, failure_reason: reason },
    );
  }

  /** The file is unreadable as a video: no retry can fix it (TD-07). */
  private async probe(
    inputUrl: string,
    signal: AbortSignal,
  ): Promise<ProbeResult> {
    try {
      return await this.ffmpeg.probe(inputUrl, signal);
    } catch (error) {
      if (
        error instanceof ProbeParseError ||
        error instanceof ProcessFailedError
      ) {
        throw new VideoProcessingFailure(
          VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private async createPlayback(
    videoId: string,
    inputUrl: string,
    scratch: string,
    signal: AbortSignal,
  ): Promise<PlaybackOutcome> {
    const outputPath = join(scratch, SCRATCH_FILES.PLAYBACK);
    const key = playbackObjectKey(videoId);
    await this.ffmpeg.remuxFaststart(inputUrl, outputPath, signal);
    await this.storage.uploadFile(key, outputPath, PLAYBACK_MIME_TYPE, signal);
    return {
      playback_key: key,
      playback_compatible: true,
      mime_type: PLAYBACK_MIME_TYPE,
    };
  }

  private async createThumbnail(
    videoId: string,
    inputUrl: string,
    durationSeconds: number | null,
    scratch: string,
    signal: AbortSignal,
  ): Promise<string> {
    const outputPath = join(scratch, SCRATCH_FILES.THUMBNAIL);
    const key = thumbnailObjectKey(videoId);
    await this.ffmpeg.extractThumbnail(
      inputUrl,
      thumbnailOffsetSeconds(durationSeconds),
      outputPath,
      signal,
    );
    await this.storage.putObject(
      key,
      await readFile(outputPath),
      THUMBNAIL_MIME_TYPE,
    );
    return key;
  }
}
