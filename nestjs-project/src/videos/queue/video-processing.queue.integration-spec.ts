import { getQueueToken } from '@nestjs/bullmq';
import type { ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import { randomUUID } from 'crypto';
import queueConfig from '../../config/queue.config';
import { QueueModule } from '../../queue/queue.module';
import { VideoProcessingQueue } from './video-processing.queue';
import { VideoQueueModule } from './video-queue.module';
import {
  PROCESS_VIDEO_JOB,
  type ProcessVideoJobData,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from './video-queue.constants';

type QueueConfig = ConfigType<typeof queueConfig>;

const TEST_QUEUE_CONFIG: QueueConfig = {
  host: 'valkey',
  port: 6379,
  prefix: `streamtube-it-queue-${randomUUID()}`,
};

describe('VideoProcessingQueue (integration — Valkey)', () => {
  let module: TestingModule;
  let producer: VideoProcessingQueue;
  let queue: Queue<ProcessVideoJobData>;
  let worker: Worker<ProcessVideoJobData>;

  /** Moves the next waiting job to `active`, as a worker would. */
  async function takeNextJob(token: string) {
    const job = await worker.getNextJob(token);
    if (!job) {
      throw new Error('expected a waiting job to be picked up');
    }
    return job;
  }

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [QueueModule, VideoQueueModule],
    })
      .overrideProvider(queueConfig.KEY)
      .useValue(TEST_QUEUE_CONFIG)
      .compile();
    await module.init();

    producer = module.get(VideoProcessingQueue);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));

    // Manual worker (no processor, no autorun): jobs only move to `active`
    // when the test asks for them.
    worker = new Worker<ProcessVideoJobData>(VIDEO_PROCESSING_QUEUE, null, {
      connection: {
        host: TEST_QUEUE_CONFIG.host,
        port: TEST_QUEUE_CONFIG.port,
      },
      prefix: TEST_QUEUE_CONFIG.prefix,
      autorun: false,
    });
    await worker.waitUntilReady();
  }, 30000);

  beforeEach(async () => {
    // `drain(true)` also removes delayed jobs.
    await queue.drain(true);
    await queue.clean(0, 0, 'active');
    await queue.clean(0, 0, 'completed');
    await queue.clean(0, 0, 'failed');
  });

  afterAll(async () => {
    await worker?.close(true);
    const maintenance = module?.get<Queue>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
    await queue?.obliterate({ force: true });
    await maintenance?.obliterate({ force: true });
    await module?.close();
  });

  it('should connect with the configured prefix', () => {
    expect(queue.opts.prefix).toBe(TEST_QUEUE_CONFIG.prefix);
    expect(queue.opts.connection).toMatchObject({ host: 'valkey', port: 6379 });
  });

  describe('enqueue', () => {
    it('should add a process-video job keyed by videoId with the retry policy', async () => {
      const videoId = randomUUID();

      await producer.enqueue(videoId);

      const job = await queue.getJob(videoId);
      expect(job).toBeDefined();
      expect(job!.id).toBe(videoId);
      expect(job!.name).toBe(PROCESS_VIDEO_JOB);
      expect(job!.data).toEqual({ videoId });
      expect(job!.opts).toMatchObject({
        attempts: 3,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: true,
        removeOnFail: 1000,
      });
      expect(await job!.getState()).toBe('waiting');
    });

    it('should keep a single job when the same video is enqueued twice', async () => {
      const videoId = randomUUID();

      await producer.enqueue(videoId);
      await producer.enqueue(videoId);

      const counts = await queue.getJobCounts('waiting', 'delayed', 'active');
      expect(counts.waiting + counts.delayed + counts.active).toBe(1);
    });
  });

  describe('enqueueIfMissing', () => {
    it('should add the job and return true when the video has none', async () => {
      const videoId = randomUUID();

      await expect(producer.enqueueIfMissing(videoId)).resolves.toBe(true);

      const job = await queue.getJob(videoId);
      expect(job!.name).toBe(PROCESS_VIDEO_JOB);
      expect(job!.opts).toMatchObject({ attempts: 3 });
      expect(await job!.getState()).toBe('waiting');
    });

    it('should return false and keep the single waiting job', async () => {
      const videoId = randomUUID();
      await producer.enqueue(videoId);
      const before = await queue.getJob(videoId);

      await expect(producer.enqueueIfMissing(videoId)).resolves.toBe(false);

      const after = await queue.getJob(videoId);
      expect(after!.timestamp).toBe(before!.timestamp);
      expect(await queue.getWaitingCount()).toBe(1);
    });

    it('should return false and leave an active job untouched', async () => {
      const videoId = randomUUID();
      await producer.enqueue(videoId);
      const active = await takeNextJob(randomUUID());

      await expect(producer.enqueueIfMissing(videoId)).resolves.toBe(false);

      const job = await queue.getJob(videoId);
      expect(await job!.getState()).toBe('active');
      expect(job!.processedOn).toBe(active.processedOn);
    });

    it('should return false and leave a delayed job untouched', async () => {
      const videoId = randomUUID();
      await producer.enqueue(videoId);
      const token = randomUUID();
      const active = await takeNextJob(token);
      await active.moveToDelayed(Date.now() + 60000, token);

      await expect(producer.enqueueIfMissing(videoId)).resolves.toBe(false);

      expect(await (await queue.getJob(videoId))!.getState()).toBe('delayed');
      expect(await queue.getWaitingCount()).toBe(0);
    });

    it('should return false and keep a failed job with its reason', async () => {
      const videoId = randomUUID();
      await producer.enqueue(videoId);
      const token = randomUUID();
      const active = await takeNextJob(token);
      await active.moveToFailed(new UnrecoverableError('boom'), token);

      await expect(producer.enqueueIfMissing(videoId)).resolves.toBe(false);

      const job = await queue.getJob(videoId);
      expect(await job!.getState()).toBe('failed');
      expect(job!.failedReason).toBe('boom');
    });
  });

  describe('requeue', () => {
    it('should enqueue and return true when no job exists for the video', async () => {
      const videoId = randomUUID();

      await expect(producer.requeue(videoId)).resolves.toBe(true);

      expect(await (await queue.getJob(videoId))!.getState()).toBe('waiting');
    });

    it('should replace a failed job with a new waiting job and return true', async () => {
      const videoId = randomUUID();
      await producer.enqueue(videoId);
      const token = randomUUID();
      const active = await takeNextJob(token);
      await active.moveToFailed(new UnrecoverableError('boom'), token);
      expect(await (await queue.getJob(videoId))!.getState()).toBe('failed');

      await expect(producer.requeue(videoId)).resolves.toBe(true);

      const fresh = await queue.getJob(videoId);
      expect(await fresh!.getState()).toBe('waiting');
      expect(fresh!.attemptsMade).toBe(0);
      expect(fresh!.failedReason).toBeUndefined();
      expect(await queue.getFailedCount()).toBe(0);
    });

    it('should replace a waiting job and keep a single job', async () => {
      const videoId = randomUUID();
      await producer.enqueue(videoId);
      const before = await queue.getJob(videoId);

      await expect(producer.requeue(videoId)).resolves.toBe(true);

      const after = await queue.getJob(videoId);
      expect(await after!.getState()).toBe('waiting');
      expect(after!.timestamp).toBeGreaterThanOrEqual(before!.timestamp);
      expect(await queue.getWaitingCount()).toBe(1);
    });

    it('should return false and leave the job untouched when it is active', async () => {
      const videoId = randomUUID();
      await producer.enqueue(videoId);
      const active = await takeNextJob(randomUUID());

      await expect(producer.requeue(videoId)).resolves.toBe(false);

      const job = await queue.getJob(videoId);
      expect(await job!.getState()).toBe('active');
      expect(job!.processedOn).toBe(active.processedOn);
      expect(await queue.getWaitingCount()).toBe(0);
    });
  });
});
