import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { type FindOptionsWhere, Raw, type Repository } from 'typeorm';
import videoConfig from '../config/video.config';
import { FfmpegService } from '../ffmpeg/ffmpeg.service';
import { ProbeParseError, type ProbeResult } from '../ffmpeg/ffprobe-parser';
import { ProcessFailedError } from '../ffmpeg/process-runner';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import {
  playbackObjectKey,
  thumbnailObjectKey,
  VIDEO_MAX_SIZE_BYTES,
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

/** Ownership of one processing run, taken by `claim()`. */
export interface ProcessingClaim {
  videoId: string;
  /** Fresh UUID of this run; only its holder may set `pronto`/`erro`. */
  token: string;
  originalKey: string;
}

interface ClaimedRow {
  id: string;
  original_key: string;
}

/**
 * Turns an uploaded video in `processando` into `pronto`: real size check,
 * metadata, faststart rendition (when the codecs allow it) and thumbnail.
 *
 * BullMQ delivers a job at least once (lost lock, stalled job, two workers),
 * so the same video may be processed by two runs at the same time. Each run
 * first claims the video with its own token (`claim`); the final `pronto` and
 * `markFailed` only apply while that token still owns the row, so the last
 * claimer wins and an outdated run can no longer change the status.
 *
 * The generated objects use deterministic keys (`playbackObjectKey`,
 * `thumbnailObjectKey`): two runs over the same original produce the same
 * content, so overwriting is harmless. They are written first and only become
 * visible through the conditional `pronto` update — media routes answer only
 * for `pronto` and read the keys from the row.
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
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  /**
   * Atomically takes ownership of a video in `processando` with a new token
   * (and restarts `processing_started_at`, the sweeper's stuck clock). A
   * previous owner loses it. `null` when the video is missing or no longer in
   * `processando`: there is nothing to do.
   */
  async claim(videoId: string): Promise<ProcessingClaim | null> {
    const token = randomUUID();
    const result = await this.videoRepository
      .createQueryBuilder()
      .update(Video)
      .set({ processing_token: token, processing_started_at: () => 'now()' })
      .where('id = :id AND status = :status', {
        id: videoId,
        status: VideoStatus.PROCESSANDO,
      })
      .returning(['id', 'original_key'])
      .execute();
    const [row] = result.raw as ClaimedRow[];
    if (!row) return null;
    return { videoId: row.id, token, originalKey: row.original_key };
  }

  /**
   * Returns `true` when this run set `pronto`, `false` when it lost ownership
   * meanwhile (the row is left alone). Throws `VideoProcessingFailure` when the
   * file cannot be processed or the deadline (`signal`) passed; any other
   * error is transient. Writing `erro` is the consumer's job (`markFailed`).
   *
   * `signal` reaches every storage call and ffmpeg run. It is checked again
   * right before `pronto`, and the `pronto` UPDATE itself only applies while
   * `processing_started_at + VIDEO_PROCESSING_TIMEOUT_MS` is still ahead of
   * the database clock: a run that reaches it past the deadline (even if the
   * deadline passes during the UPDATE) gets `PROCESSING_TIMEOUT`, never
   * `pronto`.
   */
  async process(claim: ProcessingClaim, signal: AbortSignal): Promise<boolean> {
    const { videoId, token, originalKey } = claim;
    const scratch = await this.scratchDirectory.create(videoId, token);
    try {
      const head = await this.storage.headObject(originalKey, signal);
      if (head.contentLength > VIDEO_MAX_SIZE_BYTES) {
        throw new VideoProcessingFailure(
          VIDEO_PROCESSING_FAILURE_REASONS.SIZE_EXCEEDED,
        );
      }

      // Local signing, no request to the storage: nothing to abort.
      const inputUrl = await this.storage.presignInternalGet(originalKey);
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

      if (signal.aborted) {
        throw this.timeoutFailure();
      }

      // The deadline may still pass while this UPDATE runs, so the database
      // decides: `processing_started_at` comes from its clock (`claim`), and
      // `clock_timestamp()` is the time the row is actually written.
      const result = await this.videoRepository.update(
        {
          ...this.ownedBy(claim),
          processing_started_at: Raw(
            (column) =>
              `${column} + make_interval(secs => :timeoutSeconds) > clock_timestamp()`,
            { timeoutSeconds: this.config.processingTimeoutMs / 1000 },
          ),
        },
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
          processing_token: null,
          ...playback,
        },
      );
      if (result.affected) {
        return true;
      }
      // Still the owner: only the deadline condition failed. The consumer
      // turns this into `erro`/PROCESSING_TIMEOUT with this token.
      if (await this.videoRepository.exists({ where: this.ownedBy(claim) })) {
        throw this.timeoutFailure();
      }
      this.logger.warn(
        `video ${videoId}: run ${token} lost ownership; pronto not written`,
      );
      return false;
    } finally {
      await this.scratchDirectory.remove(scratch);
    }
  }

  /**
   * Final failure of the processing run (TD-08/TD-09): `processando` → `erro`
   * with the reason, only while `token` still owns the video. Returns `false`
   * when it does not (another run took over, or the video already left
   * `processando`) — the row is not touched.
   */
  async markFailed(
    videoId: string,
    token: string,
    reason: VideoProcessingFailureReason,
  ): Promise<boolean> {
    const result = await this.videoRepository.update(
      this.ownedBy({ videoId, token }),
      {
        status: VideoStatus.ERRO,
        failure_reason: reason,
        processing_token: null,
      },
    );
    return (result.affected ?? 0) > 0;
  }

  /** The row while `token` still owns it in `processando`. */
  private ownedBy({
    videoId,
    token,
  }: Pick<ProcessingClaim, 'videoId' | 'token'>): FindOptionsWhere<Video> {
    return {
      id: videoId,
      status: VideoStatus.PROCESSANDO,
      processing_token: token,
    };
  }

  private timeoutFailure(): VideoProcessingFailure {
    return new VideoProcessingFailure(
      VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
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
      await readFile(outputPath, { signal }),
      THUMBNAIL_MIME_TYPE,
      signal,
    );
    return key;
  }
}
