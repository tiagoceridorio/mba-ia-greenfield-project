import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { randomBytes, randomUUID } from 'crypto';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { DataSource, type Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import { QueueModule } from '../queue/queue.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VideoProcessingQueue } from '../videos/queue/video-processing.queue';
import {
  type ProcessVideoJobData,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/queue/video-queue.constants';
import { VideoQueueModule } from '../videos/queue/video-queue.module';
import { originalObjectKey } from '../videos/videos.constants';
import { VideoProcessingConsumer } from './video-processing.consumer';
import { VIDEO_PROCESSING_FAILURE_REASONS } from './video-processing.constants';
import { VideoProcessingModule } from './video-processing.module';

jest.setTimeout(60000);

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const MINIO_ENDPOINT = 'http://minio:9000';
const WAIT_TIMEOUT_MS = 20000;
const POLL_INTERVAL_MS = 100;

const TEST_STORAGE_CONFIG: ConfigType<typeof storageConfig> = {
  internalEndpoint: MINIO_ENDPOINT,
  publicEndpoint: MINIO_ENDPOINT,
  region: process.env.STORAGE_REGION ?? 'us-east-1',
  accessKeyId: process.env.STORAGE_ACCESS_KEY!,
  secretAccessKey: process.env.STORAGE_SECRET_KEY!,
  bucket: 'streamtube-storage-it',
  internalUrlTtlSeconds: 21600,
  publicUrlTtlSeconds: 900,
};

/**
 * Own prefix: the `video-worker` container consumes the default prefix and
 * must not steal (or be stolen) these jobs.
 */
const TEST_QUEUE_CONFIG: ConfigType<typeof queueConfig> = {
  host: 'valkey',
  port: 6379,
  prefix: `streamtube-it-consumer-${randomUUID()}`,
};

async function waitFor<T>(
  description: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
): Promise<T> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

describe('VideoProcessingConsumer (integration — Valkey, Postgres, MinIO, ffmpeg)', () => {
  let module: TestingModule;
  let consumer: VideoProcessingConsumer;
  let producer: VideoProcessingQueue;
  let queue: Queue<ProcessVideoJobData>;
  let storage: StorageService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let scratchRoot: string;
  const createdVideoIds: string[] = [];

  async function createProcessingVideo(original: Buffer): Promise<Video> {
    const user = await dataSource.getRepository(User).save({
      email: `consumer_${randomUUID()}@example.com`,
      password: 'hashed',
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: 'consumer',
      nickname: `cons_${randomBytes(6).toString('hex')}`,
      user_id: user.id,
    });
    const id = randomUUID();
    createdVideoIds.push(id);
    const video = await videoRepository.save({
      id,
      channel_id: channel.id,
      slug: randomBytes(8).toString('base64url').slice(0, 11),
      status: VideoStatus.PROCESSANDO,
      original_filename: 'not-a-video.mp4',
      declared_size_bytes: original.length,
      original_key: originalObjectKey(id),
      processing_started_at: new Date(),
    });
    await storage.putObject(video.original_key, original, 'video/mp4');
    return video;
  }

  beforeAll(async () => {
    scratchRoot = await mkdtemp(join(tmpdir(), 'consumer-it-'));

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forFeature(videoConfig),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        QueueModule,
        VideoQueueModule,
        VideoProcessingModule,
      ],
      providers: [VideoProcessingConsumer],
    })
      .overrideProvider(queueConfig.KEY)
      .useValue(TEST_QUEUE_CONFIG)
      .overrideProvider(storageConfig.KEY)
      .useValue(TEST_STORAGE_CONFIG)
      .overrideProvider(videoConfig.KEY)
      .useValue({
        scratchDir: scratchRoot,
        processingTimeoutMs: 7200000,
        processingAttempts: 3,
        // VideoProcessingModule registers the sweeper scheduler on init.
        sweepIntervalMs: 900000,
      } as ConfigType<typeof videoConfig>)
      .compile();
    await module.init();

    consumer = module.get(VideoProcessingConsumer);
    producer = module.get(VideoProcessingQueue);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);

    consumer.start();
    await consumer.worker.waitUntilReady();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    await consumer?.worker.close();
    for (const id of createdVideoIds) {
      await storage.deleteObject(originalObjectKey(id));
    }
    const maintenance = module?.get<Queue>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
    await queue?.obliterate({ force: true });
    await maintenance?.obliterate({ force: true });
    if (dataSource) {
      await cleanAllTables(dataSource);
    }
    await module?.close();
    await rm(scratchRoot, { recursive: true, force: true });
  });

  it('should fail a job whose original is not a video with PROBE_FAILED and no retry', async () => {
    const video = await createProcessingVideo(
      Buffer.from('definitely not a video file'),
    );

    await producer.enqueue(video.id);

    const failedJob = await waitFor(
      'the job to reach failed',
      async () => {
        const job = await queue.getJob(video.id);
        return { job, state: await job?.getState() };
      },
      ({ state }) => state === 'failed',
    );
    expect(failedJob.job!.attemptsMade).toBe(1);
    expect(failedJob.job!.failedReason).toBe(
      VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
    );

    const failedVideo = await waitFor(
      'the video to reach erro',
      () => videoRepository.findOneByOrFail({ id: video.id }),
      (row) => row.status !== VideoStatus.PROCESSANDO,
    );
    expect(failedVideo.status).toBe(VideoStatus.ERRO);
    expect(failedVideo.failure_reason).toBe(
      VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
    );
  });
});
