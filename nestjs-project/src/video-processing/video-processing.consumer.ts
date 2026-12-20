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
  /**
   * Token of the run this worker claimed, per video (`jobId = videoId`), kept
   * from the claim until the run succeeds or `onFailed` consumes it.
   */
  private readonly claimedTokens = new Map<string, string>();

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
   * BullMQ has no job timeout (TD-04/TD-08). At the deadline the abort signal
   * cancels ffmpeg and every storage call, and the run races the deadline
   * itself: the job rejects with `UnrecoverableError(PROCESSING_TIMEOUT)` even
   * if a call ignores the signal (a hung DB query, for instance). A late run
   * left behind cannot set `pronto`: the service checks the signal before it
   * and the `pronto` UPDATE carries the deadline on the database clock, while
   * `onFailed` takes the ownership away by marking `erro`. A claim that only
   * answers after the deadline marks `erro` itself (`failLateClaim`).
   */
  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    const controller = new AbortController();
    const deadline = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener(
        'abort',
        () =>
          reject(
            new UnrecoverableError(
              VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
            ),
          ),
        { once: true },
      );
    });
    const timer = setTimeout(
      () => controller.abort(),
      this.config.processingTimeoutMs,
    );
    try {
      await Promise.race([
        this.run(job.data.videoId, controller.signal),
        deadline,
      ]);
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
   * or last attempt) moves the video to `erro` (TD-08/TD-09), and only with
   * the token this worker claimed for it: a run that lost ownership, or a
   * failure without a claim here (the claim itself failed or hung), leaves
   * the status to the current owner or to the sweeper.
   */
  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;
    const { videoId } = job.data;
    const token = this.claimedTokens.get(videoId);
    this.claimedTokens.delete(videoId);
    const reason = this.finalFailureReason(job, error);
    if (!reason) {
      this.logger.warn(
        `video ${videoId}: attempt ${job.attemptsMade} failed (${error.message}); will retry`,
      );
      return;
    }
    if (!token) {
      this.logger.warn(
        `video ${videoId}: failed (${reason}) without a claim by this worker; status left to its owner or the sweeper`,
      );
      return;
    }
    try {
      if (await this.processing.markFailed(videoId, token, reason)) {
        this.logger.warn(`video ${videoId}: marked as erro (${reason})`);
      } else {
        this.logger.warn(
          `video ${videoId}: not marked as erro (${reason}); the run lost ownership`,
        );
      }
    } catch (markError) {
      // Event handler: rethrowing would only become an unhandled rejection.
      // The video stays in `processando` and the sweeper re-enqueues it.
      this.logger.error(
        `could not mark video ${videoId} as failed (${reason})`,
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

  /**
   * Claims the video and processes it. The token stays in `claimedTokens`
   * when the run fails, for `onFailed`; a success removes it (only if it is
   * still this run's token, since a newer run may have replaced it).
   */
  private async run(videoId: string, signal: AbortSignal): Promise<void> {
    const claim = await this.processing.claim(videoId);
    if (!claim) {
      this.logger.log(`video ${videoId}: not in processando; nothing to do`);
      return;
    }
    if (signal.aborted) {
      await this.failLateClaim(videoId, claim.token);
      return;
    }
    this.claimedTokens.set(videoId, claim.token);
    const owned = await this.processing.process(claim, signal);
    if (this.claimedTokens.get(videoId) === claim.token) {
      this.claimedTokens.delete(videoId);
    }
    if (!owned) {
      this.logger.warn(
        `video ${videoId}: another run took over; this one finished without changing the status`,
      );
    }
  }

  /**
   * The claim answered after the deadline: the job already failed and
   * `onFailed` ran without a token, so nobody else would release this one.
   * Marks `erro`/`PROCESSING_TIMEOUT` with it, through the same conditional
   * path as `onFailed` (a newer claimer keeps the video). Runs detached from
   * the job, so failures are logged, not thrown; the sweeper is the fallback.
   */
  private async failLateClaim(videoId: string, token: string): Promise<void> {
    const reason = VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT;
    try {
      if (await this.processing.markFailed(videoId, token, reason)) {
        this.logger.warn(
          `video ${videoId}: claimed after the deadline; marked as erro (${reason})`,
        );
      } else {
        this.logger.warn(
          `video ${videoId}: claimed after the deadline; not marked as erro (${reason}), the run lost ownership`,
        );
      }
    } catch (markError) {
      this.logger.error(
        `could not mark video ${videoId} as failed (${reason}) after a late claim`,
        markError instanceof Error ? markError.stack : String(markError),
      );
    }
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
