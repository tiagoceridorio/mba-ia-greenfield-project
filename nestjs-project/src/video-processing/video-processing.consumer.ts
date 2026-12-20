import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { type Job, UnrecoverableError } from 'bullmq';
import videoConfig from '../config/video.config';
import {
  type ProcessVideoJobData,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/queue/video-queue.constants';
import { VIDEO_PROCESSING_FAILURE_REASONS } from './video-processing.constants';
import {
  VideoProcessingFailure,
  type VideoProcessingFailureReason,
} from './video-processing.failure';
import { VideoProcessingService } from './video-processing.service';

const KNOWN_FAILURE_REASONS: ReadonlySet<string> = new Set(
  Object.values(VIDEO_PROCESSING_FAILURE_REASONS),
);

function isFailureReason(value: string): value is VideoProcessingFailureReason {
  return KNOWN_FAILURE_REASONS.has(value);
}

/**
 * Consumer of the `video-processing` queue, registered only by the
 * `WorkerModule` (phase-03-videos/TD-05). The worker is created with
 * `autorun: false`; `start()` is called by the `WorkerModule` once the scratch
 * root has been emptied, so a boot cleanup never races a running job.
 */
@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 1, autorun: false })
export class VideoProcessingConsumer extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingConsumer.name);

  constructor(
    private readonly processing: VideoProcessingService,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {
    super();
  }

  /**
   * Starts pulling jobs. `Worker.run()` only settles when the worker closes,
   * so it is not awaited here (same as BullMQ's own `autorun`).
   */
  start(): void {
    void this.runWorker();
  }

  /**
   * BullMQ has no job timeout: the abort signal reaches ffmpeg and the S3
   * upload, and a timed-out or unprocessable video is not retried (TD-04/TD-08).
   */
  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.config.processingTimeoutMs,
    );
    try {
      await this.processing.process(
        job.data.videoId,
        job.attemptsMade,
        controller.signal,
      );
    } catch (error) {
      if (controller.signal.aborted) {
        throw new UnrecoverableError(
          VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
        );
      }
      if (error instanceof VideoProcessingFailure) {
        throw new UnrecoverableError(error.reason);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Emitted on every failed attempt. Only the final one (unrecoverable error
   * or last attempt) moves the video to `erro` (TD-08/TD-09).
   */
  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;
    const reason = this.finalFailureReason(job, error);
    if (!reason) {
      this.logger.warn(
        `video ${job.data.videoId}: attempt ${job.attemptsMade} failed (${error.message}); will retry`,
      );
      return;
    }
    this.logger.warn(`video ${job.data.videoId}: marked as erro (${reason})`);
    try {
      await this.processing.markFailed(job.data.videoId, reason);
    } catch (markError) {
      // Event handler: rethrowing would only become an unhandled rejection.
      // The video stays in `processando` and the sweeper re-enqueues it.
      this.logger.error(
        `could not mark video ${job.data.videoId} as failed (${reason})`,
        markError instanceof Error ? markError.stack : String(markError),
      );
    }
  }

  @OnWorkerEvent('active')
  onActive(job: Job<ProcessVideoJobData>): void {
    this.logger.log(
      `video ${job.data.videoId}: processing started (attempt ${job.attemptsMade + 1})`,
    );
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job<ProcessVideoJobData>): void {
    this.logger.log(`video ${job.data.videoId}: processing finished`);
  }

  @OnWorkerEvent('ready')
  onReady(): void {
    this.logger.log(
      `connected, listening on queue "${VIDEO_PROCESSING_QUEUE}"`,
    );
  }

  /** Without a listener, an `error` event (e.g. Valkey down) crashes the process. */
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(
      `queue "${VIDEO_PROCESSING_QUEUE}" error: ${error.message}`,
      error.stack,
    );
  }

  private finalFailureReason(
    job: Job<ProcessVideoJobData>,
    error: Error,
  ): VideoProcessingFailureReason | null {
    if (error instanceof UnrecoverableError) {
      if (isFailureReason(error.message)) return error.message;
      this.logger.warn(
        `unrecoverable error without a known reason for video ${job.data.videoId}: ${error.message}`,
      );
      return VIDEO_PROCESSING_FAILURE_REASONS.RETRIES_EXHAUSTED;
    }
    if (job.attemptsMade >= (job.opts.attempts ?? 1)) {
      return VIDEO_PROCESSING_FAILURE_REASONS.RETRIES_EXHAUSTED;
    }
    return null;
  }

  private async runWorker(): Promise<void> {
    try {
      await this.worker.run();
    } catch (error) {
      this.logger.error(
        'video-processing worker stopped with an error',
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
