import { Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { type Job, UnrecoverableError } from 'bullmq';
import { randomUUID } from 'crypto';
import videoConfig from '../config/video.config';
import type { ProcessVideoJobData } from '../videos/queue/video-queue.constants';
import { VideoProcessingConsumer } from './video-processing.consumer';
import { VIDEO_PROCESSING_FAILURE_REASONS } from './video-processing.constants';
import { VideoProcessingFailure } from './video-processing.failure';
import { VideoProcessingService } from './video-processing.service';

const TIMEOUT_MS = 5000;
const ATTEMPTS = 3;

function buildJob(attemptsMade: number): Job<ProcessVideoJobData> {
  return {
    data: { videoId: randomUUID() },
    attemptsMade,
    opts: { attempts: ATTEMPTS },
  } as unknown as Job<ProcessVideoJobData>;
}

/** Rejects like the real ffmpeg runner does once the signal is aborted. */
function rejectOnAbort(signal: AbortSignal): Promise<void> {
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
  let processMock: jest.Mock<Promise<void>, [string, number, AbortSignal]>;
  let markFailedMock: jest.Mock<Promise<void>, [string, string]>;

  beforeEach(async () => {
    processMock = jest.fn<Promise<void>, [string, number, AbortSignal]>();
    markFailedMock = jest.fn<Promise<void>, [string, string]>();
    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingConsumer,
        {
          provide: VideoProcessingService,
          useValue: { process: processMock, markFailed: markFailedMock },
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
  });

  describe('process', () => {
    it('should process the video with the attempt number and a live signal', async () => {
      processMock.mockResolvedValue(undefined);
      const job = buildJob(1);

      await consumer.process(job);

      expect(processMock).toHaveBeenCalledWith(
        job.data.videoId,
        1,
        expect.any(AbortSignal),
      );
      expect(processMock.mock.calls[0][2].aborted).toBe(false);
    });

    it('should abort the signal and throw UnrecoverableError(PROCESSING_TIMEOUT) after the timeout', async () => {
      jest.useFakeTimers();
      processMock.mockImplementation((_id, _attempts, signal) =>
        rejectOnAbort(signal),
      );

      const result = consumer.process(buildJob(0));
      jest.advanceTimersByTime(TIMEOUT_MS);

      await expect(result).rejects.toThrow(UnrecoverableError);
      await expect(result).rejects.toThrow(
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
      expect(processMock.mock.calls[0][2].aborted).toBe(true);
    });

    it('should not abort before the timeout and clear the timer when done', async () => {
      jest.useFakeTimers();
      processMock.mockResolvedValue(undefined);

      await consumer.process(buildJob(0));

      expect(jest.getTimerCount()).toBe(0);
      expect(processMock.mock.calls[0][2].aborted).toBe(false);
    });

    it('should clear the timer when processing fails', async () => {
      jest.useFakeTimers();
      processMock.mockRejectedValue(new Error('network'));

      await expect(consumer.process(buildJob(0))).rejects.toThrow('network');

      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
      VIDEO_PROCESSING_FAILURE_REASONS.SIZE_EXCEEDED,
    ])(
      'should turn VideoProcessingFailure(%s) into an UnrecoverableError with the reason',
      async (reason) => {
        processMock.mockRejectedValue(new VideoProcessingFailure(reason));

        const result = consumer.process(buildJob(0));

        await expect(result).rejects.toBeInstanceOf(UnrecoverableError);
        await expect(result).rejects.toThrow(reason);
      },
    );

    it('should rethrow transient errors as they are so BullMQ retries them', async () => {
      const transient = new Error('ECONNRESET');
      processMock.mockRejectedValue(transient);

      await expect(consumer.process(buildJob(0))).rejects.toBe(transient);
    });
  });

  describe('onFailed', () => {
    it('should mark the video with the reason of an UnrecoverableError on the first attempt', async () => {
      const job = buildJob(1);

      await consumer.onFailed(
        job,
        new UnrecoverableError(VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED),
      );

      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
      );
    });

    it('should mark PROCESSING_TIMEOUT from the timeout UnrecoverableError', async () => {
      const job = buildJob(1);

      await consumer.onFailed(
        job,
        new UnrecoverableError(
          VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
        ),
      );

      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      );
    });

    it.each([1, ATTEMPTS - 1])(
      'should not change the video on a transient failure with attemptsMade = %i',
      async (attemptsMade) => {
        await consumer.onFailed(buildJob(attemptsMade), new Error('network'));

        expect(markFailedMock).not.toHaveBeenCalled();
      },
    );

    it('should mark RETRIES_EXHAUSTED when the last attempt fails', async () => {
      const job = buildJob(ATTEMPTS);

      await consumer.onFailed(job, new Error('network'));

      expect(markFailedMock).toHaveBeenCalledWith(
        job.data.videoId,
        VIDEO_PROCESSING_FAILURE_REASONS.RETRIES_EXHAUSTED,
      );
    });

    it('should ignore the event when the job is undefined', async () => {
      await consumer.onFailed(undefined, new Error('stalled'));

      expect(markFailedMock).not.toHaveBeenCalled();
    });

    it('should not throw when marking the video fails', async () => {
      markFailedMock.mockRejectedValue(new Error('db down'));

      await expect(
        consumer.onFailed(
          buildJob(1),
          new UnrecoverableError(VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED),
        ),
      ).resolves.toBeUndefined();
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
      logSpy.mockRestore();
    });

    it('should log when a job finishes', () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      const job = buildJob(0);

      consumer.onCompleted(job);

      expect(logSpy).toHaveBeenCalledWith(
        `video ${job.data.videoId}: processing finished`,
      );
      logSpy.mockRestore();
    });

    it('should warn with the reason when a job fails for good', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      markFailedMock.mockResolvedValue();
      const job = buildJob(0);

      await consumer.onFailed(
        job,
        new UnrecoverableError(VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED),
      );

      expect(warnSpy).toHaveBeenCalledWith(
        `video ${job.data.videoId}: marked as erro (${VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED})`,
      );
      warnSpy.mockRestore();
    });
  });
});
