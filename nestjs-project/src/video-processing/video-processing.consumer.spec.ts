import { Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';
import { randomUUID } from 'crypto';
import videoConfig from '../config/video.config';
import type { ProcessVideoJobData } from '../videos/queue/video-queue.constants';
import { VideoProcessingConsumer } from './video-processing.consumer';
import {
  VIDEO_PROCESSING_FAILURE_REASONS,
  VIDEO_PROCESSING_INFRA_RETRY_DELAY_MS,
  VIDEO_WORKER_RESTART_DELAY_MS,
} from './video-processing.constants';
import {
  VideoProcessingFailure,
  type VideoProcessingFailureReason,
} from './video-processing.failure';
import {
  type ProcessingClaim,
  VideoProcessingService,
} from './video-processing.service';

const TIMEOUT_MS = 5000;
const ATTEMPTS = 3;

type MoveToDelayed = jest.Mock<Promise<void>, [number, string?]>;

function buildJob(
  attemptsMade: number,
  timestamp = Date.now(),
): Job<ProcessVideoJobData> & {
  moveToDelayed: MoveToDelayed;
} {
  return {
    data: { videoId: randomUUID() },
    attemptsMade,
    timestamp,
    opts: { attempts: ATTEMPTS },
    moveToDelayed: jest
      .fn<Promise<void>, [number, string?]>()
      .mockResolvedValue(undefined),
  } as unknown as Job<ProcessVideoJobData> & { moveToDelayed: MoveToDelayed };
}

/** A Postgres/storage outage as the drivers report it (socket error code). */
function outage(code = 'ECONNREFUSED'): Error {
  return Object.assign(new Error(`connect ${code} db:5432`), { code });
}

const LOCK_TOKEN = 'lock-token';

function claimOf(job: Job<ProcessVideoJobData>): ProcessingClaim {
  return {
    videoId: job.data.videoId,
    token: randomUUID(),
    originalKey: `videos/${job.data.videoId}/original`,
  };
}

/** Rejects like the real ffmpeg runner does once the signal is aborted. */
function rejectOnAbort(signal: AbortSignal): Promise<boolean> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    });
  });
}

describe('VideoProcessingConsumer', () => {
  let consumer: VideoProcessingConsumer;
  let claimMock: jest.Mock<Promise<ProcessingClaim | null>, [string]>;
  let processMock: jest.Mock<Promise<boolean>, [ProcessingClaim, AbortSignal]>;
  let markFailedMock: jest.Mock<
    Promise<boolean>,
    [string, string, VideoProcessingFailureReason]
  >;

  /** Runs a job that fails with `error` after claiming, then emits `failed`. */
  async function failAfterClaim(
    job: Job<ProcessVideoJobData>,
    error: Error,
  ): Promise<ProcessingClaim> {
    const claim = claimOf(job);
    claimMock.mockResolvedValue(claim);
    processMock.mockRejectedValue(error);
    const thrown = await consumer.process(job).then(
      () => {
        throw new Error('expected the job to fail');
      },
      (rejection: Error) => rejection,
    );
    await consumer.onFailed(job, thrown);
    return claim;
  }

  beforeEach(async () => {
    claimMock = jest.fn<Promise<ProcessingClaim | null>, [string]>();
    processMock = jest.fn<Promise<boolean>, [ProcessingClaim, AbortSignal]>();
    markFailedMock = jest
      .fn<Promise<boolean>, [string, string, VideoProcessingFailureReason]>()
      .mockResolvedValue(true);
    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingConsumer,
        {
          provide: VideoProcessingService,
          useValue: {
            claim: claimMock,
            process: processMock,
            markFailed: markFailedMock,
          },
        },
        {
          provide: videoConfig.KEY,
          useValue: {
            processingTimeoutMs: TIMEOUT_MS,
          } as ConfigType<typeof videoConfig>,
        },
      ],
    }).compile();
    consumer = module.get(VideoProcessingConsumer);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('process', () => {
    it('should claim the video and process it with the claim and a live signal', async () => {
      const job = buildJob(1);
      const claim = claimOf(job);
      claimMock.mockResolvedValue(claim);
      processMock.mockResolvedValue(true);

      await consumer.process(job);

      expect(claimMock).toHaveBeenCalledWith(job.data.videoId);
      expect(processMock).toHaveBeenCalledWith(claim, expect.any(AbortSignal));
      expect(processMock.mock.calls[0][1].aborted).toBe(false);
    });

    it('should finish without processing when the claim finds nothing in processando', async () => {
      claimMock.mockResolvedValue(null);

      await expect(consumer.process(buildJob(0))).resolves.toBeUndefined();

      expect(processMock).not.toHaveBeenCalled();
    });

    it('should complete without error when the run lost ownership', async () => {
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      processMock.mockResolvedValue(false);

      await expect(consumer.process(job)).resolves.toBeUndefined();
    });

    it('should abort the signal and throw UnrecoverableError(PROCESSING_TIMEOUT) after the timeout', async () => {
      jest.useFakeTimers();
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      processMock.mockImplementation((_claim, signal) => rejectOnAbort(signal));

      const result = consumer.process(job);
      const settled = Promise.all([
        expect(result).rejects.toThrow(UnrecoverableError),
        expect(result).rejects.toThrow(
          VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
        ),
      ]);
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS);

      await settled;
      expect(processMock.mock.calls[0][1].aborted).toBe(true);
    });

    it('should reject at the deadline even when a call ignores the signal and never settles', async () => {
      jest.useFakeTimers();
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      processMock.mockReturnValue(new Promise<boolean>(() => undefined));

      const result = consumer.process(job);
      const settled = expect(result).rejects.toThrow(
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS);

      await settled;
      await expect(result).rejects.toBeInstanceOf(UnrecoverableError);
    });

    it('should reject at the deadline when the claim itself hangs, without processing', async () => {
      jest.useFakeTimers();
      claimMock.mockReturnValue(
        new Promise<ProcessingClaim | null>(() => undefined),
      );

      const result = consumer.process(buildJob(0));
      const settled = expect(result).rejects.toThrow(
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS);

      await settled;
      expect(processMock).not.toHaveBeenCalled();
    });

    it('should mark PROCESSING_TIMEOUT with the token of a claim that answers after the deadline, without processing', async () => {
      jest.useFakeTimers();
      const job = buildJob(0);
      const claim = claimOf(job);
      // The claim UPDATE succeeds in the database, but answers 2 s late.
      claimMock.mockReturnValue(
        new Promise((resolve) =>
          setTimeout(() => resolve(claim), TIMEOUT_MS + 2000),
        ),
      );

      const result = consumer.process(job);
      const failed = result.then(
        () => {
          throw new Error('expected the job to fail');
        },
        (rejection: Error) => rejection,
      );
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS);
      // The job failed at the deadline, before the claim: no token yet.
      await consumer.onFailed(job, await failed);
      expect(markFailedMock).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(2000);

      expect(markFailedMock).toHaveBeenCalledTimes(1);
      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        claim.token,
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
      expect(processMock).not.toHaveBeenCalled();
    });

    it('should log, not throw, when marking a late claim fails', async () => {
      jest.useFakeTimers();
      const errorLog = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const job = buildJob(0);
      claimMock.mockReturnValue(
        new Promise((resolve) =>
          setTimeout(() => resolve(claimOf(job)), TIMEOUT_MS + 1),
        ),
      );
      markFailedMock.mockRejectedValue(new Error('db down'));

      const result = consumer.process(job);
      const settled = expect(result).rejects.toThrow(
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS + 1);

      await settled;
      expect(markFailedMock).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalledWith(
        `could not mark video ${job.data.videoId} as failed (PROCESSING_TIMEOUT) after a late claim`,
        expect.any(String),
      );
    });

    it('should turn the service PROCESSING_TIMEOUT (answer after the deadline) into the timeout UnrecoverableError', async () => {
      jest.useFakeTimers();
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      // The service answers 1 s after the deadline with its own timeout check.
      processMock.mockImplementation(
        () =>
          new Promise<boolean>((_resolve, reject) =>
            setTimeout(
              () =>
                reject(
                  new VideoProcessingFailure(
                    VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
                  ),
                ),
              TIMEOUT_MS + 1000,
            ),
          ),
      );

      const result = consumer.process(job);
      const settled = expect(result).rejects.toThrow(
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS + 1000);

      await settled;
    });

    it('should not abort before the timeout and clear the timer when done', async () => {
      jest.useFakeTimers();
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      processMock.mockResolvedValue(true);

      await consumer.process(job);

      expect(jest.getTimerCount()).toBe(0);
      expect(processMock.mock.calls[0][1].aborted).toBe(false);
    });

    it('should clear the timer when processing fails', async () => {
      jest.useFakeTimers();
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      processMock.mockRejectedValue(new Error('network'));

      await expect(consumer.process(job)).rejects.toThrow('network');

      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
      VIDEO_PROCESSING_FAILURE_REASONS.SIZE_EXCEEDED,
    ])(
      'should turn VideoProcessingFailure(%s) into an UnrecoverableError with the reason',
      async (reason) => {
        const job = buildJob(0);
        claimMock.mockResolvedValue(claimOf(job));
        processMock.mockRejectedValue(new VideoProcessingFailure(reason));

        const result = consumer.process(job);

        await expect(result).rejects.toBeInstanceOf(UnrecoverableError);
        await expect(result).rejects.toThrow(reason);
      },
    );

    it('should rethrow other errors as they are so BullMQ retries them, without delaying the job', async () => {
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      const other = new Error('ECONNRESET');
      processMock.mockRejectedValue(other);

      await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBe(other);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });
  });

  describe('process — transient infrastructure errors', () => {
    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });

    it.each(['ECONNREFUSED', 'ENOTFOUND', '57P01'])(
      'should delay the job by the fixed wait with its lock token and throw DelayedError when the claim fails with %s',
      async (code) => {
        jest.useFakeTimers({ now: new Date('2026-12-21T10:00:00.000Z') });
        const job = buildJob(1);
        claimMock.mockRejectedValue(outage(code));

        await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBeInstanceOf(
          DelayedError,
        );

        expect(job.moveToDelayed).toHaveBeenCalledWith(
          Date.now() + VIDEO_PROCESSING_INFRA_RETRY_DELAY_MS,
          LOCK_TOKEN,
        );
        expect(processMock).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
      },
    );

    it('should stop delaying once the job is older than the processing timeout, so the outage spends attempts', async () => {
      const job = buildJob(0, Date.now() - TIMEOUT_MS - 1);
      const error = outage('ENOTFOUND');
      claimMock.mockRejectedValue(error);

      await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBe(error);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('should still delay a job created just inside the processing timeout', async () => {
      const job = buildJob(0, Date.now() - TIMEOUT_MS + 1000);
      claimMock.mockRejectedValue(outage());

      await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBeInstanceOf(
        DelayedError,
      );
    });

    it('should delay the job when the storage is unreachable after the claim', async () => {
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      processMock.mockRejectedValue(outage('ECONNRESET'));

      await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBeInstanceOf(
        DelayedError,
      );
      expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    });

    it('should drop the claimed token so a later failure without a new claim cannot use it', async () => {
      const job = buildJob(ATTEMPTS - 1);
      claimMock.mockResolvedValueOnce(claimOf(job));
      processMock.mockRejectedValueOnce(outage());
      await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBeInstanceOf(
        DelayedError,
      );

      // Next delivery: the claim itself fails for good (not an outage).
      const lastJob = buildJob(ATTEMPTS);
      Object.assign(lastJob, { data: job.data });
      const bug = new Error('bug');
      claimMock.mockRejectedValueOnce(bug);
      await expect(consumer.process(lastJob, LOCK_TOKEN)).rejects.toBe(bug);
      await consumer.onFailed(lastJob, bug);

      expect(markFailedMock).not.toHaveBeenCalled();
    });

    it('should mark erro with the token of the new claim when the delivery after an outage fails for good', async () => {
      const job = buildJob(0);
      claimMock.mockResolvedValueOnce(claimOf(job));
      processMock.mockRejectedValueOnce(outage());
      await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBeInstanceOf(
        DelayedError,
      );

      const claim = await failAfterClaim(
        job,
        new VideoProcessingFailure(
          VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
        ),
      );

      expect(markFailedMock).toHaveBeenCalledTimes(1);
      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        claim.token,
        VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
      );
    });

    it('should rethrow the original error and keep the token when the job cannot be delayed', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const job = buildJob(ATTEMPTS);
      const claim = claimOf(job);
      claimMock.mockResolvedValue(claim);
      const error = outage();
      processMock.mockRejectedValue(error);
      job.moveToDelayed.mockRejectedValue(new Error('Missing lock for job'));

      await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBe(error);
      await consumer.onFailed(job, error);

      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        claim.token,
        VIDEO_PROCESSING_FAILURE_REASONS.RETRIES_EXHAUSTED,
      );
    });

    it('should not delay an unprocessable file', async () => {
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      processMock.mockRejectedValue(
        new VideoProcessingFailure(
          VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
          { cause: outage() },
        ),
      );

      await expect(consumer.process(job, LOCK_TOKEN)).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('should not delay the job at the deadline, even when the hung call later fails with an outage', async () => {
      jest.useFakeTimers();
      const job = buildJob(0);
      claimMock.mockResolvedValue(claimOf(job));
      processMock.mockImplementation(
        () =>
          new Promise<boolean>((_resolve, reject) =>
            setTimeout(() => reject(outage()), TIMEOUT_MS + 1000),
          ),
      );

      const result = consumer.process(job, LOCK_TOKEN);
      const settled = expect(result).rejects.toThrow(
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS + 1000);

      await settled;
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('should not delay without the lock token and follow the usual path', async () => {
      const job = buildJob(0);
      const error = outage();
      claimMock.mockRejectedValue(error);

      await expect(consumer.process(job)).rejects.toBe(error);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });
  });

  describe('worker loop', () => {
    type FakeWorker = {
      run: jest.Mock<Promise<void>, []>;
      closing: Promise<void> | undefined;
    };

    function attachWorker(): FakeWorker {
      const worker: FakeWorker = {
        run: jest.fn<Promise<void>, []>(),
        closing: undefined,
      };
      Object.assign(consumer, { _worker: worker });
      return worker;
    }

    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
    });

    it('should call run() again after the restart delay when it rejects', async () => {
      const worker = attachWorker();
      worker.run
        .mockRejectedValueOnce(new Error('Connection is closed.'))
        .mockResolvedValueOnce(undefined);

      consumer.start();
      await jest.advanceTimersByTimeAsync(VIDEO_WORKER_RESTART_DELAY_MS - 1);
      expect(worker.run).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1);
      expect(worker.run).toHaveBeenCalledTimes(2);

      // run() resolved: the worker closed, the loop is over.
      await jest.advanceTimersByTimeAsync(VIDEO_WORKER_RESTART_DELAY_MS * 3);
      expect(worker.run).toHaveBeenCalledTimes(2);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('should not call run() again when it rejects while the worker is closing', async () => {
      const worker = attachWorker();
      worker.run.mockImplementationOnce(() => {
        worker.closing = Promise.resolve();
        return Promise.reject(new Error('Connection is closed.'));
      });

      consumer.start();
      await jest.advanceTimersByTimeAsync(VIDEO_WORKER_RESTART_DELAY_MS * 3);

      expect(worker.run).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('should not call run() again when the worker starts closing during the restart delay', async () => {
      const worker = attachWorker();
      worker.run.mockRejectedValueOnce(new Error('Connection is closed.'));

      consumer.start();
      await jest.advanceTimersByTimeAsync(1);
      worker.closing = Promise.resolve();
      await jest.advanceTimersByTimeAsync(VIDEO_WORKER_RESTART_DELAY_MS * 3);

      expect(worker.run).toHaveBeenCalledTimes(1);
    });

    it('should keep restarting while run() keeps rejecting', async () => {
      const worker = attachWorker();
      worker.run.mockRejectedValue(new Error('Connection is closed.'));

      consumer.start();
      await jest.advanceTimersByTimeAsync(VIDEO_WORKER_RESTART_DELAY_MS * 3);

      expect(worker.run).toHaveBeenCalledTimes(4);
      worker.closing = Promise.resolve();
      await jest.advanceTimersByTimeAsync(VIDEO_WORKER_RESTART_DELAY_MS);
    });
  });

  describe('onFailed', () => {
    it('should mark the video with the reason and the token of the failed run', async () => {
      const job = buildJob(0);

      const claim = await failAfterClaim(
        job,
        new VideoProcessingFailure(
          VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
        ),
      );

      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        claim.token,
        VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
      );
    });

    it('should mark PROCESSING_TIMEOUT with the token when the deadline wins', async () => {
      jest.useFakeTimers();
      const job = buildJob(0);
      const claim = claimOf(job);
      claimMock.mockResolvedValue(claim);
      processMock.mockReturnValue(new Promise<boolean>(() => undefined));

      const result = consumer.process(job).catch((error: Error) => error);
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS);
      await consumer.onFailed(job, (await result) as Error);

      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        claim.token,
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
    });

    it.each([1, ATTEMPTS - 1])(
      'should not change the video on a transient failure with attemptsMade = %i',
      async (attemptsMade) => {
        await failAfterClaim(buildJob(attemptsMade), new Error('network'));

        expect(markFailedMock).not.toHaveBeenCalled();
      },
    );

    it('should mark RETRIES_EXHAUSTED with the token when the last attempt fails', async () => {
      const job = buildJob(ATTEMPTS);

      const claim = await failAfterClaim(job, new Error('network'));

      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        claim.token,
        VIDEO_PROCESSING_FAILURE_REASONS.RETRIES_EXHAUSTED,
      );
    });

    it('should not mark the video when this worker holds no claim for it', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const job = buildJob(1);

      await consumer.onFailed(
        job,
        new UnrecoverableError(VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED),
      );

      expect(markFailedMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        `video ${job.data.videoId}: failed (PROBE_FAILED) without a claim by this worker; status left to its owner or the sweeper`,
      );
    });

    it('should use a token only once', async () => {
      const job = buildJob(0);
      const error = new VideoProcessingFailure(
        VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
      );
      await failAfterClaim(job, error);

      await consumer.onFailed(job, new UnrecoverableError(error.reason));

      expect(markFailedMock).toHaveBeenCalledTimes(1);
    });

    it('should log, and not claim success, when the run lost ownership', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      markFailedMock.mockResolvedValue(false);
      const job = buildJob(0);

      await failAfterClaim(
        job,
        new VideoProcessingFailure(
          VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
        ),
      );

      expect(warnSpy).toHaveBeenCalledWith(
        `video ${job.data.videoId}: not marked as erro (PROBE_FAILED); the run lost ownership`,
      );
      expect(warnSpy).not.toHaveBeenCalledWith(
        `video ${job.data.videoId}: marked as erro (PROBE_FAILED)`,
      );
    });

    it('should ignore the event when the job is undefined', async () => {
      await consumer.onFailed(undefined, new Error('stalled'));

      expect(markFailedMock).not.toHaveBeenCalled();
    });

    it('should not throw when marking the video fails', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      markFailedMock.mockRejectedValue(new Error('db down'));

      await expect(
        failAfterClaim(
          buildJob(0),
          new VideoProcessingFailure(
            VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
          ),
        ),
      ).resolves.toBeDefined();
    });
  });

  describe('job lifecycle logs', () => {
    it('should log when a job starts, with the 1-based attempt number', () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const job = buildJob(1);

      consumer.onActive(job);

      expect(logSpy).toHaveBeenCalledWith(
        `video ${job.data.videoId}: processing started (attempt 2)`,
      );
    });

    it('should log when a job finishes', () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const job = buildJob(0);

      consumer.onCompleted(job);

      expect(logSpy).toHaveBeenCalledWith(
        `video ${job.data.videoId}: processing finished`,
      );
    });

    it('should warn with the reason when a job fails for good', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const job = buildJob(0);

      await failAfterClaim(
        job,
        new VideoProcessingFailure(
          VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
        ),
      );

      expect(warnSpy).toHaveBeenCalledWith(
        `video ${job.data.videoId}: marked as erro (${VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED})`,
      );
    });
  });
});
