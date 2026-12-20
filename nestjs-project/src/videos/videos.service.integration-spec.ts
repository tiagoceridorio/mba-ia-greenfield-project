import { getQueueToken } from '@nestjs/bullmq';
import type { ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { randomBytes, randomUUID } from 'crypto';
import { DataSource, type Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { QueueModule } from '../queue/queue.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import {
  MAX_VIDEO_SIZE_BYTES,
  Video,
  VideoStatus,
} from './entities/video.entity';
import {
  type ProcessVideoJobData,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from './queue/video-queue.constants';
import {
  InvalidPartNumberException,
  UploadIncompleteException,
  VideoNotFoundException,
} from './videos.exceptions';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const MINIO_ENDPOINT = 'http://minio:9000';
/** Below one part (64 MiB), so a single PUT completes the upload. */
const SMALL_VIDEO_BYTES = 1024 * 1024 + 123;

const TEST_STORAGE_CONFIG: ConfigType<typeof storageConfig> = {
  internalEndpoint: MINIO_ENDPOINT,
  // The test uploads from inside the container, so the "public" URL must
  // resolve here as well.
  publicEndpoint: MINIO_ENDPOINT,
  region: process.env.STORAGE_REGION ?? 'us-east-1',
  accessKeyId: process.env.STORAGE_ACCESS_KEY!,
  secretAccessKey: process.env.STORAGE_SECRET_KEY!,
  bucket: 'streamtube-storage-it',
  internalUrlTtlSeconds: 21600,
  publicUrlTtlSeconds: 900,
};

const TEST_QUEUE_CONFIG: ConfigType<typeof queueConfig> = {
  host: 'valkey',
  port: 6379,
  prefix: `streamtube-it-queue-${randomUUID()}`,
};

describe('VideosService (integration — Postgres, MinIO, Valkey)', () => {
  let module: TestingModule;
  let service: VideosService;
  let storage: StorageService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let processingQueue: Queue<ProcessVideoJobData>;
  const createdVideoIds: string[] = [];
  let userCounter = 0;

  async function createOwner(): Promise<User> {
    const users = dataSource.getRepository(User);
    const user = await users.save(
      users.create({
        email: `videos_svc_${++userCounter}_${randomUUID()}@example.com`,
        password: 'hashed',
      }),
    );
    const channels = dataSource.getRepository(Channel);
    await channels.save(
      channels.create({
        name: `ch${userCounter}`,
        nickname: `vid_${randomBytes(6).toString('hex')}`,
        user_id: user.id,
      }),
    );
    return user;
  }

  async function createDraft(userId: string, sizeBytes: number) {
    const draft = await service.createDraft(userId, {
      filename: 'clip.mp4',
      size_bytes: sizeBytes,
      mime_type: 'video/mp4',
    });
    createdVideoIds.push(draft.id);
    return draft;
  }

  async function pendingUploadsOf(videoId: string) {
    return storage.listMultipartUploads(`videos/${videoId}/`);
  }

  async function putPart(url: string, body: Buffer): Promise<number> {
    const response = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(body),
    });
    await response.arrayBuffer();
    return response.status;
  }

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        QueueModule,
        VideosModule,
      ],
    })
      .overrideProvider(storageConfig.KEY)
      .useValue(TEST_STORAGE_CONFIG)
      .overrideProvider(queueConfig.KEY)
      .useValue(TEST_QUEUE_CONFIG)
      .compile();
    await module.init();

    service = module.get(VideosService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    processingQueue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
  }, 30000);

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    for (const id of createdVideoIds) {
      for (const upload of await pendingUploadsOf(id)) {
        await storage.abortMultipartUpload(upload.key, upload.uploadId);
      }
      await storage.deleteObject(`videos/${id}/original`);
    }
    await processingQueue?.obliterate({ force: true });
    await module
      ?.get<Queue>(getQueueToken(VIDEO_MAINTENANCE_QUEUE))
      .obliterate({ force: true });
    if (dataSource) {
      await cleanAllTables(dataSource);
    }
    await module?.close();
  });

  describe('createDraft', () => {
    it('should persist a 10GB draft with an open multipart upload', async () => {
      const owner = await createOwner();

      const draft = await createDraft(owner.id, MAX_VIDEO_SIZE_BYTES);

      expect(draft.part_count).toBe(160);
      expect(draft.status).toBe(VideoStatus.RASCUNHO);
      const stored = await videoRepository.findOneByOrFail({ id: draft.id });
      expect(stored.status).toBe(VideoStatus.RASCUNHO);
      expect(stored.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(stored.slug).toBe(draft.slug);
      expect(stored.upload_id).toEqual(expect.any(String));
      expect(stored.declared_size_bytes).toBe(MAX_VIDEO_SIZE_BYTES);
      expect(stored.original_key).toBe(`videos/${draft.id}/original`);

      const uploads = await pendingUploadsOf(draft.id);
      expect(uploads).toEqual([
        expect.objectContaining({
          key: `videos/${draft.id}/original`,
          uploadId: stored.upload_id,
        }),
      ]);
    });
  });

  describe('signPart', () => {
    it('should sign the remainder for the last part and reject part_count + 1', async () => {
      const owner = await createOwner();
      const draft = await createDraft(owner.id, 100000000);

      const last = await service.signPart(owner.id, draft.id, 2);

      expect(last.content_length).toBe(32891136);
      expect(last.url).toContain(`videos/${draft.id}/original`);
      await expect(
        service.signPart(owner.id, draft.id, draft.part_count + 1),
      ).rejects.toBeInstanceOf(InvalidPartNumberException);
    });
  });

  describe('completeUpload', () => {
    it('should move the video to processando and enqueue a job keyed by its id', async () => {
      const owner = await createOwner();
      const draft = await createDraft(owner.id, SMALL_VIDEO_BYTES);
      const part = await service.signPart(owner.id, draft.id, 1);
      expect(await putPart(part.url, randomBytes(SMALL_VIDEO_BYTES))).toBe(200);

      await service.completeUpload(owner.id, draft.id);

      const stored = await videoRepository.findOneByOrFail({ id: draft.id });
      expect(stored.status).toBe(VideoStatus.PROCESSANDO);
      expect(stored.upload_id).toBeNull();
      expect(stored.size_bytes).toBe(SMALL_VIDEO_BYTES);
      expect(stored.processing_started_at).toBeInstanceOf(Date);
      const job = await processingQueue.getJob(draft.id);
      expect(job?.data).toEqual({ videoId: draft.id });
      const head = await storage.headObject(`videos/${draft.id}/original`);
      expect(head.contentLength).toBe(SMALL_VIDEO_BYTES);
    });

    it('should throw UPLOAD_INCOMPLETE and keep the draft and the multipart when a part is missing', async () => {
      const owner = await createOwner();
      const draft = await createDraft(owner.id, SMALL_VIDEO_BYTES);

      await expect(
        service.completeUpload(owner.id, draft.id),
      ).rejects.toBeInstanceOf(UploadIncompleteException);

      const stored = await videoRepository.findOneByOrFail({ id: draft.id });
      expect(stored.status).toBe(VideoStatus.RASCUNHO);
      expect(stored.upload_id).not.toBeNull();
      expect(await pendingUploadsOf(draft.id)).toHaveLength(1);
    });
  });

  describe('abortUpload', () => {
    it('should remove the draft and the multipart upload', async () => {
      const owner = await createOwner();
      const draft = await createDraft(owner.id, SMALL_VIDEO_BYTES);

      await service.abortUpload(owner.id, draft.id);

      expect(await videoRepository.findOneBy({ id: draft.id })).toBeNull();
      expect(await pendingUploadsOf(draft.id)).toHaveLength(0);
    });
  });

  describe('ownership', () => {
    it('should throw VIDEO_NOT_FOUND for every operation on a video of another channel', async () => {
      const owner = await createOwner();
      const stranger = await createOwner();
      const draft = await createDraft(owner.id, SMALL_VIDEO_BYTES);

      await expect(
        service.signPart(stranger.id, draft.id, 1),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      await expect(
        service.completeUpload(stranger.id, draft.id),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      await expect(
        service.abortUpload(stranger.id, draft.id),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      await expect(
        service.findBySlugForOwner(stranger.id, draft.slug),
      ).rejects.toBeInstanceOf(VideoNotFoundException);

      const own = await service.findBySlugForOwner(owner.id, draft.slug);
      expect(own.id).toBe(draft.id);
      expect(await pendingUploadsOf(draft.id)).toHaveLength(1);
    });
  });
});
