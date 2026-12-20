import { getQueueToken } from '@nestjs/bullmq';
import type { ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { randomBytes, randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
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
import { Video, VideoStatus } from './entities/video.entity';
import {
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from './queue/video-queue.constants';
import { VideoMediaService } from './video-media.service';
import {
  VIDEO_STORAGE_PREFIX,
  originalObjectKey,
  playbackObjectKey,
} from './videos.constants';
import { VideosModule } from './videos.module';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const MINIO_ENDPOINT = 'http://minio:9000';
const OBJECT_BYTES = 4096;

const TEST_STORAGE_CONFIG: ConfigType<typeof storageConfig> = {
  internalEndpoint: MINIO_ENDPOINT,
  // The test follows the presigned URLs from inside the container, so the
  // "public" endpoint must resolve here as well.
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
  prefix: `streamtube-it-media-${randomUUID()}`,
};

describe('VideoMediaService (integration — Postgres, MinIO)', () => {
  let module: TestingModule;
  let service: VideoMediaService;
  let storage: StorageService;
  let dataSource: DataSource;
  const createdKeys: string[] = [];

  async function createOwner(): Promise<User> {
    const users = dataSource.getRepository(User);
    const user = await users.save(
      users.create({
        email: `media_svc_${randomUUID()}@example.com`,
        password: 'hashed',
      }),
    );
    const channels = dataSource.getRepository(Channel);
    await channels.save(
      channels.create({
        name: 'media',
        nickname: `med_${randomBytes(6).toString('hex')}`,
        user_id: user.id,
      }),
    );
    return user;
  }

  /** A ready video whose objects really exist in the bucket. */
  async function seedReadyVideo(
    userId: string,
    withPlayback: boolean,
  ): Promise<{ video: Video; original: Buffer; playback: Buffer }> {
    const channel = await dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: userId });
    const id = randomUUID();
    const original = randomBytes(OBJECT_BYTES);
    const playback = randomBytes(OBJECT_BYTES);
    await storage.putObject(originalObjectKey(id), original, 'video/mp4');
    createdKeys.push(originalObjectKey(id));
    if (withPlayback) {
      await storage.putObject(playbackObjectKey(id), playback, 'video/mp4');
      createdKeys.push(playbackObjectKey(id));
    }
    const videos = dataSource.getRepository(Video);
    const video = await videos.save(
      videos.create({
        id,
        channel_id: channel.id,
        slug: randomBytes(8).toString('base64url').slice(0, 11),
        status: VideoStatus.PRONTO,
        original_filename: 'aula.mp4',
        declared_size_bytes: OBJECT_BYTES,
        size_bytes: OBJECT_BYTES,
        original_key: originalObjectKey(id),
        playback_key: withPlayback ? playbackObjectKey(id) : null,
        playback_compatible: withPlayback,
        mime_type: 'video/mp4',
        upload_id: null,
      }),
    );
    return { video, original, playback };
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

    service = module.get(VideoMediaService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
  }, 30000);

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await storage.deleteObject(key);
    }
    for (const queueName of [VIDEO_PROCESSING_QUEUE, VIDEO_MAINTENANCE_QUEUE]) {
      await module
        ?.get<Queue>(getQueueToken(queueName))
        .obliterate({ force: true });
    }
    if (dataSource) {
      await cleanAllTables(dataSource);
    }
    await module?.close();
  });

  it('should return a stream URL that the storage answers with 206 for a Range request', async () => {
    const owner = await createOwner();
    const { video, playback } = await seedReadyVideo(owner.id, true);

    const url = await service.getStreamUrl(owner.id, video.slug);
    const response = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
    const body = Buffer.from(await response.arrayBuffer());

    expect(new URL(url).origin).toBe(MINIO_ENDPOINT);
    expect(new URL(url).pathname).toContain(
      `/${VIDEO_STORAGE_PREFIX}${video.id}/playback.mp4`,
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(
      `bytes 0-1023/${OBJECT_BYTES}`,
    );
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(body.equals(playback.subarray(0, 1024))).toBe(true);
  });

  it('should stream the original when the video has no playback rendition', async () => {
    const owner = await createOwner();
    const { video, original } = await seedReadyVideo(owner.id, false);

    const url = await service.getStreamUrl(owner.id, video.slug);
    const response = await fetch(url, {
      headers: { Range: 'bytes=1024-2047' },
    });
    const body = Buffer.from(await response.arrayBuffer());

    expect(new URL(url).pathname).toContain(`/${originalObjectKey(video.id)}`);
    expect(response.status).toBe(206);
    expect(body.equals(original.subarray(1024, 2048))).toBe(true);
  });

  it('should return a download URL served with Content-Disposition: attachment', async () => {
    const owner = await createOwner();
    const { video, original } = await seedReadyVideo(owner.id, true);

    const url = await service.getDownloadUrl(owner.id, video.slug);
    const response = await fetch(url);
    const body = Buffer.from(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="aula.mp4"; filename*=UTF-8''aula.mp4`,
    );
    expect(body.equals(original)).toBe(true);
  });
});
