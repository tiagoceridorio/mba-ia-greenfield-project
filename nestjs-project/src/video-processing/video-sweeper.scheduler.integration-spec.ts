import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import queueConfig from '../config/queue.config';
import videoConfig from '../config/video.config';
import { QueueModule } from '../queue/queue.module';
import {
  SWEEP_VIDEOS_JOB,
  VIDEO_MAINTENANCE_FAILED_JOBS_KEPT,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_SWEEPER_SCHEDULER_ID,
} from '../videos/queue/video-queue.constants';
import { VideoQueueModule } from '../videos/queue/video-queue.module';
import { VideoSweeperScheduler } from './video-sweeper.scheduler';

const SWEEP_INTERVAL_MS = 900000;

/** Own prefix: the `video-worker` container must not see this scheduler. */
const TEST_QUEUE_CONFIG: ConfigType<typeof queueConfig> = {
  host: 'valkey',
  port: 6379,
  prefix: `streamtube-it-scheduler-${randomUUID()}`,
};

/** One "boot" of the worker: compile + init runs `onApplicationBootstrap`. */
async function boot(): Promise<TestingModule> {
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forFeature(videoConfig),
      QueueModule,
      VideoQueueModule,
    ],
    providers: [VideoSweeperScheduler],
  })
    .overrideProvider(queueConfig.KEY)
    .useValue(TEST_QUEUE_CONFIG)
    .overrideProvider(videoConfig.KEY)
    .useValue({
      sweepIntervalMs: SWEEP_INTERVAL_MS,
    } as ConfigType<typeof videoConfig>)
    .compile();
  await module.init();
  return module;
}

describe('VideoSweeperScheduler (integration — Valkey)', () => {
  let first: TestingModule;
  let second: TestingModule | undefined;
  let maintenance: Queue;

  beforeAll(async () => {
    first = await boot();
    maintenance = first.get(getQueueToken(VIDEO_MAINTENANCE_QUEUE));
  }, 30000);

  afterAll(async () => {
    await maintenance?.obliterate({ force: true });
    await first
      ?.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE))
      .obliterate({ force: true });
    await second?.close();
    await first?.close();
  });

  it('should register the video-sweeper scheduler every 900000 ms', async () => {
    const scheduler = await maintenance.getJobScheduler(
      VIDEO_SWEEPER_SCHEDULER_ID,
    );

    expect(scheduler).toBeDefined();
    expect(scheduler!.every).toBe(SWEEP_INTERVAL_MS);
    expect(scheduler!.name).toBe(SWEEP_VIDEOS_JOB);
    expect(scheduler!.template?.opts).toMatchObject({
      removeOnComplete: true,
      removeOnFail: VIDEO_MAINTENANCE_FAILED_JOBS_KEPT,
    });
  });

  it('should keep a single scheduler after booting again', async () => {
    second = await boot();
    await first.get(VideoSweeperScheduler).onApplicationBootstrap();

    const schedulers = await maintenance.getJobSchedulers(0, -1);

    expect(schedulers).toHaveLength(1);
    expect(schedulers[0].key).toBe(VIDEO_SWEEPER_SCHEDULER_ID);
    expect(schedulers[0].every).toBe(SWEEP_INTERVAL_MS);
    expect(await maintenance.getJobSchedulersCount()).toBe(1);
  });
});
