import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import { randomBytes, randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import storageConfig from '../src/config/storage.config';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import {
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../src/videos/queue/video-queue.constants';
import {
  originalObjectKey,
  playbackObjectKey,
  thumbnailObjectKey,
} from '../src/videos/videos.constants';
import type { ErrorResponse, LoginResponse } from './types/auth-responses';
import type { VideoUploadSessionResponse } from './types/video-responses';

const MEDIA_BYTES = 4096;
/** Minimal JPEG framing (SOI … EOI); the storage only needs non-empty bytes. */
const THUMBNAIL_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  randomBytes(64),
  Buffer.from([0xff, 0xd9]),
]);
const MEDIA_ROUTES = ['stream', 'download', 'thumbnail'] as const;

interface SeedOptions {
  withPlayback: boolean;
  mimeType: string;
}

interface SeededVideo {
  id: string;
  slug: string;
  original: Buffer;
  playback: Buffer | null;
}

describe('Video media endpoints (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let storageOrigin: string;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
  let otherToken: string;
  const createdVideoIds: string[] = [];

  async function registerConfirmAndLogin(email: string): Promise<string> {
    const password = 'password123';
    const mailService = app.get(AuthService)['mailService'];
    let confirmationToken = '';
    jest
      .spyOn(mailService, 'sendConfirmationEmail')
      .mockImplementationOnce((_e: string, _n: string, t: string) => {
        confirmationToken = t;
        return Promise.resolve();
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: confirmationToken })
      .expect(204);
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    return (res.body as LoginResponse).access_token;
  }

  async function createDraft(
    token: string,
  ): Promise<VideoUploadSessionResponse> {
    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'aula.mp4',
        size_bytes: MEDIA_BYTES,
        mime_type: 'video/mp4',
      })
      .expect(201);
    const body = res.body as VideoUploadSessionResponse;
    createdVideoIds.push(body.id);
    return body;
  }

  /** Ready video without the worker: draft via the API, objects and row written directly. */
  async function seedReadyVideo(
    token: string,
    { withPlayback, mimeType }: SeedOptions,
  ): Promise<SeededVideo> {
    const draft = await createDraft(token);
    for (const upload of await storage.listMultipartUploads(
      `videos/${draft.id}/`,
    )) {
      await storage.abortMultipartUpload(upload.key, upload.uploadId);
    }
    const original = randomBytes(MEDIA_BYTES);
    const playback = withPlayback ? randomBytes(MEDIA_BYTES) : null;
    await storage.putObject(originalObjectKey(draft.id), original, mimeType);
    if (playback) {
      await storage.putObject(
        playbackObjectKey(draft.id),
        playback,
        'video/mp4',
      );
    }
    await storage.putObject(
      thumbnailObjectKey(draft.id),
      THUMBNAIL_BYTES,
      'image/jpeg',
    );
    await dataSource.getRepository(Video).update(
      { id: draft.id },
      {
        status: VideoStatus.PRONTO,
        upload_id: null,
        original_filename: 'aula.mp4',
        size_bytes: MEDIA_BYTES,
        playback_key: playback ? playbackObjectKey(draft.id) : null,
        thumbnail_key: thumbnailObjectKey(draft.id),
        playback_compatible: withPlayback,
        mime_type: mimeType,
      },
    );
    return { id: draft.id, slug: draft.slug, original, playback };
  }

  function getMedia(
    slug: string,
    route: (typeof MEDIA_ROUTES)[number],
    token?: string,
  ) {
    const req = request(app.getHttpServer())
      .get(`/videos/${slug}/${route}`)
      .redirects(0);
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  }

  beforeAll(async () => {
    // Own bucket and queue prefix, so the run never touches development data.
    process.env.STORAGE_BUCKET = 'streamtube-videos-e2e';
    process.env.QUEUE_PREFIX = `streamtube-e2e-media-${randomUUID()}`;

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication<INestApplication<App>>();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    storage = moduleFixture.get(StorageService);
    // Public endpoint set by test/setup-e2e-env.ts, read back from the config.
    storageOrigin = new URL(
      moduleFixture.get<ConfigType<typeof storageConfig>>(storageConfig.KEY)
        .publicEndpoint,
    ).origin;
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 30000);

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    ownerToken = await registerConfirmAndLogin(
      `owner_${randomUUID()}@example.com`,
    );
    otherToken = await registerConfirmAndLogin(
      `other_${randomUUID()}@example.com`,
    );
  });

  afterAll(async () => {
    if (storage) {
      for (const id of createdVideoIds) {
        for (const upload of await storage.listMultipartUploads(
          `videos/${id}/`,
        )) {
          await storage.abortMultipartUpload(upload.key, upload.uploadId);
        }
        for (const key of [
          originalObjectKey(id),
          playbackObjectKey(id),
          thumbnailObjectKey(id),
        ]) {
          await storage.deleteObject(key);
        }
      }
    }
    for (const queueName of [VIDEO_PROCESSING_QUEUE, VIDEO_MAINTENANCE_QUEUE]) {
      await app
        ?.get<Queue>(getQueueToken(queueName))
        .obliterate({ force: true });
    }
    if (dataSource) {
      await cleanAllTables(dataSource);
    }
    await app?.close();
  });

  // 1. GET /videos/:slug/stream

  it('stream-redirects-to-playback-with-range-support', async () => {
    const video = await seedReadyVideo(ownerToken, {
      withPlayback: true,
      mimeType: 'video/mp4',
    });

    const res = await getMedia(video.slug, 'stream', ownerToken).expect(302);

    expect(res.headers['cache-control']).toBe('no-store');
    const location = new URL(res.headers.location);
    expect(location.origin).toBe(storageOrigin);
    expect(location.pathname).toContain(`/${playbackObjectKey(video.id)}`);

    const media = await fetch(location, {
      headers: { Range: 'bytes=0-1023' },
    });
    const body = Buffer.from(await media.arrayBuffer());
    expect(media.status).toBe(206);
    expect(media.headers.get('content-range')).toBe(
      `bytes 0-1023/${MEDIA_BYTES}`,
    );
    expect(body).toHaveLength(1024);
    expect(body.equals(video.playback!.subarray(0, 1024))).toBe(true);
  });

  it('stream-incompatible-video-redirects-to-original', async () => {
    const video = await seedReadyVideo(ownerToken, {
      withPlayback: false,
      mimeType: 'video/webm',
    });

    const res = await getMedia(video.slug, 'stream', ownerToken).expect(302);

    const location = new URL(res.headers.location);
    expect(location.pathname).toContain(`/${originalObjectKey(video.id)}`);

    const media = await fetch(location);
    const body = Buffer.from(await media.arrayBuffer());
    expect(media.status).toBe(200);
    expect(media.headers.get('content-type')).toBe('video/webm');
    expect(body.equals(video.original)).toBe(true);
  });

  // 2. GET /videos/:slug/download

  it('download-redirects-with-attachment-disposition', async () => {
    const video = await seedReadyVideo(ownerToken, {
      withPlayback: true,
      mimeType: 'video/mp4',
    });

    const res = await getMedia(video.slug, 'download', ownerToken).expect(302);

    expect(res.headers['cache-control']).toBe('no-store');
    const location = new URL(res.headers.location);
    expect(location.pathname).toContain(`/${originalObjectKey(video.id)}`);

    const media = await fetch(location);
    const body = Buffer.from(await media.arrayBuffer());
    expect(media.status).toBe(200);
    expect(media.headers.get('content-disposition')).toMatch(
      /^attachment; filename="aula\.mp4"/,
    );
    expect(body.equals(video.original)).toBe(true);
  });

  // 3. GET /videos/:slug/thumbnail

  it('thumbnail-redirects-to-jpeg', async () => {
    const video = await seedReadyVideo(ownerToken, {
      withPlayback: true,
      mimeType: 'video/mp4',
    });

    const res = await getMedia(video.slug, 'thumbnail', ownerToken).expect(302);

    expect(res.headers['cache-control']).toBe('no-store');
    const location = new URL(res.headers.location);
    expect(location.pathname).toContain(`/${thumbnailObjectKey(video.id)}`);

    const media = await fetch(location);
    const body = Buffer.from(await media.arrayBuffer());
    expect(media.status).toBe(200);
    expect(media.headers.get('content-type')).toBe('image/jpeg');
    expect(body.length).toBeGreaterThan(0);
  });

  // 4. Errors shared by the media routes

  it('media-routes-reject-not-ready-foreign-and-anonymous', async () => {
    const draft = await createDraft(ownerToken);

    for (const route of MEDIA_ROUTES) {
      const res = await getMedia(draft.slug, route, ownerToken).expect(409);
      expect((res.body as ErrorResponse).error).toBe('VIDEO_NOT_READY');
    }

    await dataSource
      .getRepository(Video)
      .update(
        { id: draft.id },
        { status: VideoStatus.PROCESSANDO, upload_id: null },
      );
    for (const route of MEDIA_ROUTES) {
      const res = await getMedia(draft.slug, route, ownerToken).expect(409);
      expect((res.body as ErrorResponse).error).toBe('VIDEO_NOT_READY');
    }

    const ready = await seedReadyVideo(ownerToken, {
      withPlayback: true,
      mimeType: 'video/mp4',
    });
    for (const route of MEDIA_ROUTES) {
      const res = await getMedia(ready.slug, route, otherToken).expect(404);
      expect((res.body as ErrorResponse).error).toBe('VIDEO_NOT_FOUND');
      expect(res.headers.location).toBeUndefined();
    }

    for (const route of MEDIA_ROUTES) {
      await getMedia(ready.slug, route).expect(401);
    }
  });
});
