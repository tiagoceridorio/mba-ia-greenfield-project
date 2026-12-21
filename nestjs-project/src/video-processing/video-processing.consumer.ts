import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import videoConfig from '../config/video.config';
import {
  type ProcessVideoJobData,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/queue/video-queue.constants';
import { isTransientInfrastructureError } from './transient-infrastructure-error';
import {
  VIDEO_PROCESSING_FAILURE_REASONS,
  VIDEO_PROCESSING_INFRA_RETRY_DELAY_MS,
  VIDEO_WORKER_RESTART_DELAY_MS,
} from './video-processing.constants';
import {
  VideoProcessingFailure,
  type VideoProcessingFailureReason,
} from './video-processing.failure';
import { VideoProcessingService } from './video-processing.service';

const KNOWN_FAILURE_REASONS: ReadonlySet<string> = new Set(
  Object.values(VIDEO_PROCESSING_FAILURE_REASONS),
);

/** What one delivery of a job did: the token it claimed, if it timed out. */
interface RunAttempt {
  token?: string;
  timedOut?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
   * One delivery of the job, within the processing deadline
   * (`runWithinDeadline`). A transient infrastructure error delays the job
   * without spending an attempt (`delayAfterOutage`); every other error —
   * the deadline, an unprocessable file, anything else — follows the usual
   * attempts / `UnrecoverableError` / `onFailed` path. `token` is the job lock
   * BullMQ passes to the processor; without it the job cannot be moved.
   */
  async process(job: Job<ProcessVideoJobData>, token?: string): Promise<void> {
    const attempt: RunAttempt = {};
    try {
      await this.runWithinDeadline(job, attempt);
    } catch (error) {
      if (
        !attempt.timedOut &&
        !(error instanceof UnrecoverableError) &&
        isTransientInfrastructureError(error) &&
        this.withinOutageWindow(job)
      ) {
        await this.delayAfterOutage(job, token, attempt, error);
      }
      throw error;
    }
  }

  /**
   * Outage delays are bounded by the processing timeout counted from the job's
   * creation (`job.timestamp`), not from the last claim: each claim renews
   * `processing_started_at`, so without this bound an intermittent outage, or
   * a host that never resolves (wrong `ENOTFOUND` config), would keep the
   * video in `processando` forever. Past the window the error takes the usual
   * attempts path and ends in `erro`/`RETRIES_EXHAUSTED`.
   */
  private withinOutageWindow(job: Job<ProcessVideoJobData>): boolean {
    const createdAt = job.timestamp ?? Date.now();
    return Date.now() - createdAt < this.config.processingTimeoutMs;
  }

  /**
   * A transient outage (Postgres or storage unreachable) says nothing about
   * the video, so it must not spend an attempt (TD-08 revision 2026-12-21):
   * the job goes back to `delayed` with `skipAttempt` and `DelayedError` tells
   * BullMQ the job was moved (no `failed` event, no `onFailed`). The token this
   * run claimed is dropped: the next delivery claims a new one, which replaces
   * it in the row, so it can never be used for `erro` by a later failure.
   *
   * If the move itself fails (Valkey down too, or the lock was lost), the
   * original error is rethrown and BullMQ follows the usual path.
   */
  private async delayAfterOutage(
    job: Job<ProcessVideoJobData>,
    token: string | undefined,
    attempt: RunAttempt,
    error: unknown,
  ): Promise<void> {
    const { videoId } = job.data;
    if (!token) return;
    try {
      await job.moveToDelayed(
        Date.now() + VIDEO_PROCESSING_INFRA_RETRY_DELAY_MS,
        token,
      );
    } catch (moveError) {
      this.logger.error(
        `video ${videoId}: could not delay the job after an infrastructure error`,
        moveError instanceof Error ? moveError.stack : String(moveError),
      );
      return;
    }
    if (attempt.token && this.claimedTokens.get(videoId) === attempt.token) {
      this.claimedTokens.delete(videoId);
    }
    this.logger.warn(
      `video ${videoId}: infrastructure unavailable (${errorMessage(error)}); ` +
        `retrying in ${VIDEO_PROCESSING_INFRA_RETRY_DELAY_MS / 1000} s without spending an attempt`,
    );
    throw new DelayedError();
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
  private async runWithinDeadline(
    job: Job<ProcessVideoJobData>,
    attempt: RunAttempt,
  ): Promise<void> {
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
        this.run(job.data.videoId, controller.signal, attempt),
        deadline,
      ]);
    } catch (error) {
      if (controller.signal.aborted) {
        attempt.timedOut = true;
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
  private async run(
    videoId: string,
    signal: AbortSignal,
    attempt: RunAttempt,
  ): Promise<void> {
    const claim = await this.processing.claim(videoId);
    if (!claim) {
      this.logger.log(`video ${videoId}: not in processando; nothing to do`);
      return;
    }
    if (signal.aborted) {
      await this.failLateClaim(videoId, claim.token);
      return;
    }
    attempt.token = claim.token;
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

  /**
   * `Worker.run()` settles normally only once the worker closes. A rejection
   * (e.g. the main loop broke on a connection error) would otherwise leave
   * the process alive and consuming nothing, so the loop is started again
   * after `VIDEO_WORKER_RESTART_DELAY_MS` while the worker is not closing
   * (`run()` clears `running` in its `finally`, so it can be called again).
   */
  private async runWorker(): Promise<void> {
    for (;;) {
      try {
        await this.worker.run();
        return;
      } catch (error) {
        if (this.worker.closing) return;
        this.logger.error(
          `video-processing worker stopped with an error; restarting in ${VIDEO_WORKER_RESTART_DELAY_MS / 1000} s`,
          error instanceof Error ? error.stack : String(error),
        );
      }
      await new Promise((resolve) =>
        setTimeout(resolve, VIDEO_WORKER_RESTART_DELAY_MS),
      );
      if (this.worker.closing) return;
    }
  }
}
