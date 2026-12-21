import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { type Queue, UnrecoverableError, Worker } from 'bullmq';
import { randomBytes, randomUUID } from 'crypto';
import { DataSource, type Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import {
  type ProcessVideoJobData,
  PROCESS_VIDEO_JOB,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/queue/video-queue.constants';
import { VideoProcessingQueue } from '../videos/queue/video-processing.queue';
import { VideoQueueModule } from '../videos/queue/video-queue.module';
import { originalObjectKey } from '../videos/videos.constants';
import { VIDEO_MISSING_JOB_GRACE_MS } from './video-processing.constants';
import { VideoSweeperService } from './video-sweeper.service';

jest.setTimeout(60000);

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const MINIO_ENDPOINT = 'http://minio:9000';
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const PROCESSING_TIMEOUT_MS = 2 * HOUR_MS;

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

/** Own prefix: the `video-worker` container must not see these jobs. */
const TEST_QUEUE_CONFIG: ConfigType<typeof queueConfig> = {
  host: 'valkey',
  port: 6379,
  prefix: `streamtube-it-sweeper-${randomUUID()}`,
};

function after(base: Date, ms: number): Date {
  return new Date(base.getTime() + ms);
}

describe('VideoSweeperService (integration — Postgres, MinIO, Valkey)', () => {
  let module: TestingModule;
  let sweeper: VideoSweeperService;
  let producer: VideoProcessingQueue;
  let processingQueue: Queue<ProcessVideoJobData>;
  let storage: StorageService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let worker: Worker<ProcessVideoJobData>;
  const createdUploads: { key: string; uploadId: string }[] = [];

  async function createChannel(): Promise<Channel> {
    const user = await dataSource.getRepository(User).save({
      email: `sweeper_${randomUUID()}@example.com`,
      password: 'hashed',
    });
    return dataSource.getRepository(Channel).save({
      name: 'sweeper',
      nickname: `swp_${randomBytes(6).toString('hex')}`,
      user_id: user.id,
    });
  }

  async function startUpload(key: string): Promise<string> {
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    createdUploads.push({ key, uploadId });
    return uploadId;
  }

  async function isListed(uploadId: string): Promise<boolean> {
    const uploads = await storage.listMultipartUploads('videos/');
    return uploads.some((upload) => upload.uploadId === uploadId);
  }

  async function createDraft(): Promise<Video> {
    const channel = await createChannel();
    const id = randomUUID();
    const key = originalObjectKey(id);
    const uploadId = await startUpload(key);
    return videoRepository.save({
      id,
      channel_id: channel.id,
      slug: randomBytes(8).toString('base64url').slice(0, 11),
      status: VideoStatus.RASCUNHO,
      original_filename: 'draft.mp4',
      declared_size_bytes: 1024,
      upload_id: uploadId,
      original_key: key,
    });
  }

  async function createProcessing(startedAt: Date): Promise<Video> {
    const channel = await createChannel();
    const id = randomUUID();
    return videoRepository.save({
      id,
      channel_id: channel.id,
      slug: randomBytes(8).toString('base64url').slice(0, 11),
      status: VideoStatus.PROCESSANDO,
      original_filename: 'processing.mp4',
      declared_size_bytes: 1024,
      original_key: originalObjectKey(id),
      processing_started_at: startedAt,
    });
  }

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forFeature(videoConfig),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video]),
        QueueModule,
        VideoQueueModule,
        StorageModule,
      ],
      providers: [VideoSweeperService],
    })
      .overrideProvider(queueConfig.KEY)
      .useValue(TEST_QUEUE_CONFIG)
      .overrideProvider(storageConfig.KEY)
      .useValue(TEST_STORAGE_CONFIG)
      .overrideProvider(videoConfig.KEY)
      .useValue({
        staleUploadHours: 24,
        processingTimeoutMs: PROCESSING_TIMEOUT_MS,
        processingAttempts: 3,
      } as ConfigType<typeof videoConfig>)
      .compile();
    await module.init();

    sweeper = module.get(VideoSweeperService);
    producer = module.get(VideoProcessingQueue);
    processingQueue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);

    // Manual worker (no processor, no autorun): a job only becomes `active`
    // when the test takes it.
    worker = new Worker<ProcessVideoJobData>(VIDEO_PROCESSING_QUEUE, null, {
      connection: {
        host: TEST_QUEUE_CONFIG.host,
        port: TEST_QUEUE_CONFIG.port,
      },
      prefix: TEST_QUEUE_CONFIG.prefix,
      autorun: false,
    });
    await worker.waitUntilReady();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await processingQueue.obliterate({ force: true });
  });

  afterAll(async () => {
    await worker?.close(true);
    for (const { key, uploadId } of createdUploads) {
      if (await isListed(uploadId)) {
        await storage.abortMultipartUpload(key, uploadId);
      }
    }
    const maintenance = module?.get<Queue>(
      getQueueToken(VIDEO_MAINTENANCE_QUEUE),
    );
    await processingQueue?.obliterate({ force: true });
    await maintenance?.obliterate({ force: true });
    if (dataSource) {
      await cleanAllTables(dataSource);
    }
    await module?.close();
  });

  describe('stale uploads', () => {
    it('should abort the multipart and remove a draft after 25h', async () => {
      const now = new Date();
      const draft = await createDraft();

      const result = await sweeper.sweep(after(now, 25 * HOUR_MS));

      expect(result.abortedUploads).toBeGreaterThanOrEqual(1);
      expect(result.deletedDrafts).toBe(1);
      expect(await videoRepository.findOneBy({ id: draft.id })).toBeNull();
      expect(await isListed(draft.upload_id!)).toBe(false);
    });

    it('should leave a draft and its multipart alone after 23h', async () => {
      const now = new Date();
      const draft = await createDraft();

      const result = await sweeper.sweep(after(now, 23 * HOUR_MS));

      expect(result.deletedDrafts).toBe(0);
      const row = await videoRepository.findOneByOrFail({ id: draft.id });
      expect(row.status).toBe(VideoStatus.RASCUNHO);
      expect(row.upload_id).toBe(draft.upload_id);
      expect(await isListed(draft.upload_id!)).toBe(true);
    });

    it('should abort a multipart under videos/ without a row in the database', async () => {
      const now = new Date();
      const uploadId = await startUpload(originalObjectKey(randomUUID()));

      await sweeper.sweep(after(now, 25 * HOUR_MS));

      expect(await isListed(uploadId)).toBe(false);
    });

    it('should remove an old draft whose multipart is no longer listed', async () => {
      const now = new Date();
      const draft = await createDraft();
      await storage.abortMultipartUpload(draft.original_key, draft.upload_id!);

      const result = await sweeper.sweep(after(now, 25 * HOUR_MS));

      expect(result.deletedDrafts).toBe(1);
      expect(await videoRepository.findOneBy({ id: draft.id })).toBeNull();
    });
  });

  describe('stuck processing', () => {
    it('should re-enqueue a processando video without a job after the timeout', async () => {
      const now = new Date();
      const video = await createProcessing(now);
      const sweepAt = after(now, PROCESSING_TIMEOUT_MS + MINUTE_MS);

      const result = await sweeper.sweep(sweepAt);

      expect(result.requeuedVideos).toBe(1);
      const job = await processingQueue.getJob(video.id);
      expect(job).toBeDefined();
      expect(job!.id).toBe(video.id);
      expect(job!.name).toBe(PROCESS_VIDEO_JOB);
      expect(await job!.getState()).toBe('waiting');
      const row = await videoRepository.findOneByOrFail({ id: video.id });
      expect(row.processing_started_at!.getTime()).toBe(sweepAt.getTime());
    });

    it('should not re-enqueue a video whose job is active and keep processing_started_at', async () => {
      const now = new Date();
      const video = await createProcessing(now);
      await producer.enqueue(video.id);
      const active = await worker.getNextJob(randomUUID());
      expect(active?.id).toBe(video.id);

      const result = await sweeper.sweep(
        after(now, PROCESSING_TIMEOUT_MS + MINUTE_MS),
      );

      expect(result.requeuedVideos).toBe(0);
      expect(await processingQueue.getJobState(video.id)).toBe('active');
      const row = await videoRepository.findOneByOrFail({ id: video.id });
      expect(row.processing_started_at!.getTime()).toBe(now.getTime());
    });

    it('should leave a processando video without a job alone within the grace', async () => {
      const now = new Date();
      const video = await createProcessing(now);

      const result = await sweeper.sweep(
        after(now, VIDEO_MISSING_JOB_GRACE_MS - 1000),
      );

      expect(result.requeuedVideos).toBe(0);
      expect(await processingQueue.getJob(video.id)).toBeUndefined();
      const row = await videoRepository.findOneByOrFail({ id: video.id });
      expect(row.processing_started_at!.getTime()).toBe(now.getTime());
    });

    it('should enqueue a processando video without a job after the grace, before the timeout, keeping processing_started_at', async () => {
      const now = new Date();
      const video = await createProcessing(now);

      const result = await sweeper.sweep(
        after(now, VIDEO_MISSING_JOB_GRACE_MS + MINUTE_MS),
      );

      expect(result.requeuedVideos).toBe(1);
      const job = await processingQueue.getJob(video.id);
      expect(job!.name).toBe(PROCESS_VIDEO_JOB);
      expect(await job!.getState()).toBe('waiting');
      const row = await videoRepository.findOneByOrFail({ id: video.id });
      expect(row.processing_started_at!.getTime()).toBe(now.getTime());
    });

    it('should not touch an existing waiting job of a video before the timeout', async () => {
      const now = new Date();
      const video = await createProcessing(now);
      await producer.enqueue(video.id);
      const before = await processingQueue.getJob(video.id);

      const result = await sweeper.sweep(after(now, HOUR_MS));

      expect(result.requeuedVideos).toBe(0);
      const job = await processingQueue.getJob(video.id);
      expect(job!.timestamp).toBe(before!.timestamp);
      expect(await processingQueue.getWaitingCount()).toBe(1);
    });

    it('should not touch a delayed job of a video before the timeout', async () => {
      const now = new Date();
      const video = await createProcessing(now);
      await producer.enqueue(video.id);
      const token = randomUUID();
      const active = await worker.getNextJob(token);
      await active!.moveToDelayed(Date.now() + HOUR_MS, token);

      const result = await sweeper.sweep(after(now, HOUR_MS));

      expect(result.requeuedVideos).toBe(0);
      expect(await processingQueue.getJobState(video.id)).toBe('delayed');
    });

    it('should not touch a failed job of a video before the timeout', async () => {
      const now = new Date();
      const video = await createProcessing(now);
      await producer.enqueue(video.id);
      const token = randomUUID();
      const active = await worker.getNextJob(token);
      await active!.moveToFailed(new UnrecoverableError('boom'), token);

      const result = await sweeper.sweep(after(now, HOUR_MS));

      expect(result.requeuedVideos).toBe(0);
      expect(await processingQueue.getJobState(video.id)).toBe('failed');
    });
  });
});
