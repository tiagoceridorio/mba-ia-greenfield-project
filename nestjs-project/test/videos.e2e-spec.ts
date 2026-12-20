import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import storageConfig from '../src/config/storage.config';
import videoConfig from '../src/config/video.config';
import { StorageTimeoutException } from '../src/storage/storage.exceptions';
import { StorageService } from '../src/storage/storage.service';
import { buildSwaggerDocument } from '../src/swagger/swagger-document';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video } from '../src/videos/entities/video.entity';
import {
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../src/videos/queue/video-queue.constants';
import { VIDEO_MAX_SIZE_BYTES } from '../src/videos/videos.constants';
import type { ErrorResponse, LoginResponse } from './types/auth-responses';
import type {
  PartUrlResponse,
  VideoResponse,
  VideoStatusResponse,
  VideoUploadSessionResponse,
} from './types/video-responses';

/** One part only (below the configured part size), so a single PUT completes it. */
const SMALL_VIDEO_BYTES = 1048576;
const SLUG_REGEX = /^[A-Za-z0-9_-]{11}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface OpenApiOperation {
  responses: Record<string, { content?: Record<string, { schema: unknown }> }>;
}
type OpenApiPaths = Record<string, Record<string, OpenApiOperation>>;

/** Operations of the five upload/read routes and the error statuses each documents. */
const DOCUMENTED_ERRORS: [string, string, string[]][] = [
  ['/videos', 'post', ['400', '401', '404']],
  ['/videos/{id}/part-urls', 'post', ['400', '401', '404', '409']],
  [
    '/videos/{id}/upload/complete',
    'post',
    ['400', '401', '404', '409', '422', '503'],
  ],
  ['/videos/{id}/upload', 'delete', ['400', '401', '404', '409', '503']],
  ['/videos/{slug}', 'get', ['400', '401', '404']],
];
const ERROR_ENVELOPE_REF = { $ref: '#/components/schemas/ApiErrorEnvelope' };

describe('Videos upload & read (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let partSize: number;
  let storageOrigin: string;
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

  async function createVideo(
    token: string,
    sizeBytes: number,
  ): Promise<VideoUploadSessionResponse> {
    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'aula.mp4',
        size_bytes: sizeBytes,
        mime_type: 'video/mp4',
      })
      .expect(201);
    const body = res.body as VideoUploadSessionResponse;
    createdVideoIds.push(body.id);
    return body;
  }

  function signPart(token: string, id: string, partNumber: number) {
    return request(app.getHttpServer())
      .post(`/videos/${id}/part-urls`)
      .set('Authorization', `Bearer ${token}`)
      .send({ part_number: partNumber });
  }

  function completeUpload(token: string, id: string) {
    return request(app.getHttpServer())
      .post(`/videos/${id}/upload/complete`)
      .set('Authorization', `Bearer ${token}`);
  }

  function getVideo(token: string, slug: string) {
    return request(app.getHttpServer())
      .get(`/videos/${slug}`)
      .set('Authorization', `Bearer ${token}`);
  }

  beforeAll(async () => {
    // Own bucket and queue prefix, so the run never touches development data.
    process.env.STORAGE_BUCKET = 'streamtube-videos-e2e';
    process.env.QUEUE_PREFIX = `streamtube-e2e-queue-${randomUUID()}`;
    process.env.SWAGGER_ENABLED = 'true';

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
    SwaggerModule.setup('api/docs', app, buildSwaggerDocument(app));
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    storage = moduleFixture.get(StorageService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    // Asserted against the configured size, not a literal: the full-flow e2e
    // (SI-03.13) runs with a smaller VIDEO_PART_SIZE_BYTES.
    partSize = moduleFixture.get<ConfigType<typeof videoConfig>>(
      videoConfig.KEY,
    ).partSizeBytes;
    // Public endpoint set by test/setup-e2e-env.ts, read back from the config.
    storageOrigin = new URL(
      moduleFixture.get<ConfigType<typeof storageConfig>>(storageConfig.KEY)
        .publicEndpoint,
    ).origin;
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
        await storage.deleteObject(`videos/${id}/original`);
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
    delete process.env.SWAGGER_ENABLED;
  });

  // 1. POST /videos

  it('create-draft-returns-upload-session', async () => {
    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'aula.mp4',
        size_bytes: VIDEO_MAX_SIZE_BYTES,
        mime_type: 'video/mp4',
      })
      .expect(201);

    const body = res.body as VideoUploadSessionResponse;
    createdVideoIds.push(body.id);
    expect(body.id).toMatch(UUID_REGEX);
    expect(body.slug).toMatch(SLUG_REGEX);
    expect(body).toMatchObject({
      status: 'rascunho',
      part_size: partSize,
      part_count: Math.ceil(VIDEO_MAX_SIZE_BYTES / partSize),
    });

    const row = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: body.id });
    expect(row.status).toBe('rascunho');
    expect(row.upload_id).toEqual(expect.any(String));
  });

  it('create-draft-rejects-invalid-body-and-missing-token', async () => {
    const tooLarge = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'aula.mp4',
        size_bytes: VIDEO_MAX_SIZE_BYTES + 1,
        mime_type: 'video/mp4',
      })
      .expect(400);
    expect((tooLarge.body as ErrorResponse).error).toBe('VALIDATION_ERROR');

    const notVideo = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'aula.mp4',
        size_bytes: SMALL_VIDEO_BYTES,
        mime_type: 'image/png',
      })
      .expect(400);
    expect((notVideo.body as ErrorResponse).error).toBe('VALIDATION_ERROR');

    await request(app.getHttpServer())
      .post('/videos')
      .send({
        filename: 'aula.mp4',
        size_bytes: SMALL_VIDEO_BYTES,
        mime_type: 'video/mp4',
      })
      .expect(401);

    expect(await dataSource.getRepository(Video).count()).toBe(0);
  });

  // 2. POST /videos/:id/part-urls

  it('sign-part-returns-public-presigned-url', async () => {
    const draft = await createVideo(ownerToken, VIDEO_MAX_SIZE_BYTES);

    const res = await signPart(ownerToken, draft.id, 1).expect(201);
    const body = res.body as PartUrlResponse;
    expect(body).toMatchObject({
      part_number: 1,
      content_length: partSize,
      expires_in: 900,
    });
    expect(new URL(body.url).origin).toBe(storageOrigin);

    const beyond = await signPart(
      ownerToken,
      draft.id,
      draft.part_count + 1,
    ).expect(400);
    expect((beyond.body as ErrorResponse).error).toBe('INVALID_PART_NUMBER');
  });

  // 3. POST /videos/:id/upload/complete

  it('complete-upload-transitions-and-rejects-invalid-states', async () => {
    const draft = await createVideo(ownerToken, SMALL_VIDEO_BYTES);

    const incomplete = await completeUpload(ownerToken, draft.id).expect(409);
    expect((incomplete.body as ErrorResponse).error).toBe('UPLOAD_INCOMPLETE');
    const stillDraft = await getVideo(ownerToken, draft.slug).expect(200);
    expect((stillDraft.body as VideoResponse).status).toBe('rascunho');

    const part = (await signPart(ownerToken, draft.id, 1).expect(201))
      .body as PartUrlResponse;
    const put = await fetch(part.url, {
      method: 'PUT',
      body: new Uint8Array(part.content_length),
    });
    await put.arrayBuffer();
    expect(put.status).toBe(200);

    const completed = await completeUpload(ownerToken, draft.id).expect(200);
    expect(completed.body as VideoStatusResponse).toEqual({
      id: draft.id,
      slug: draft.slug,
      status: 'processando',
    });

    const repeated = await completeUpload(ownerToken, draft.id).expect(409);
    expect((repeated.body as ErrorResponse).error).toBe('INVALID_VIDEO_STATE');
  });

  it('complete-upload-concurrent-requests-one-200-one-409', async () => {
    const draft = await createVideo(ownerToken, SMALL_VIDEO_BYTES);
    const part = (await signPart(ownerToken, draft.id, 1).expect(201))
      .body as PartUrlResponse;
    const put = await fetch(part.url, {
      method: 'PUT',
      body: new Uint8Array(part.content_length),
    });
    await put.arrayBuffer();
    expect(put.status).toBe(200);

    const responses = await Promise.all([
      completeUpload(ownerToken, draft.id),
      completeUpload(ownerToken, draft.id),
    ]);

    expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);
    const conflict = responses.find((res) => res.status === 409)!;
    expect((conflict.body as ErrorResponse).error).toBe('INVALID_VIDEO_STATE');
    const head = await storage.headObject(`videos/${draft.id}/original`);
    expect(head.contentLength).toBe(SMALL_VIDEO_BYTES);
  });

  it('upload-gone-from-storage-answers-409-on-complete-and-part-urls-and-cancel-still-works', async () => {
    const draft = await createVideo(ownerToken, SMALL_VIDEO_BYTES);
    const { upload_id } = await dataSource
      .getRepository(Video)
      .findOneByOrFail({ id: draft.id });
    // Aborted behind the API's back, as an expired upload would be.
    await storage.abortMultipartUpload(
      `videos/${draft.id}/original`,
      upload_id!,
    );

    for (const res of [
      await completeUpload(ownerToken, draft.id),
      await signPart(ownerToken, draft.id, 1),
    ]) {
      expect(res.status).toBe(409);
      expect((res.body as ErrorResponse).error).toBe('UPLOAD_NOT_FOUND');
    }
    const stillDraft = await getVideo(ownerToken, draft.slug).expect(200);
    expect((stillDraft.body as VideoResponse).status).toBe('rascunho');

    // Cancelling an upload that is already gone still succeeds and removes the draft.
    await request(app.getHttpServer())
      .delete(`/videos/${draft.id}/upload`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(204);
    await getVideo(ownerToken, draft.slug).expect(404);
  });

  it('complete-and-cancel-answer-503-storage-timeout-when-the-storage-misses-its-deadline', async () => {
    const draft = await createVideo(ownerToken, SMALL_VIDEO_BYTES);
    // The deadline itself is proven in videos.service.integration-spec (silent
    // storage); here only the HTTP contract of its outcome.
    jest
      .spyOn(storage, 'listParts')
      .mockRejectedValueOnce(new StorageTimeoutException());
    jest
      .spyOn(storage, 'abortMultipartUpload')
      .mockRejectedValueOnce(new StorageTimeoutException());

    const complete = await completeUpload(ownerToken, draft.id).expect(503);
    const cancel = await request(app.getHttpServer())
      .delete(`/videos/${draft.id}/upload`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(503);

    for (const res of [complete, cancel]) {
      expect(res.body).toEqual({
        statusCode: 503,
        error: 'STORAGE_TIMEOUT',
        message: expect.any(String) as string,
      });
    }
    const stillDraft = await getVideo(ownerToken, draft.slug).expect(200);
    expect((stillDraft.body as VideoResponse).status).toBe('rascunho');
  });

  it('complete-answers-409-upload-in-progress-when-the-row-lock-is-held-past-lock-timeout', async () => {
    const draft = await createVideo(ownerToken, SMALL_VIDEO_BYTES);
    const holder = dataSource.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    try {
      // Another operation holds the video row, as a hung complete would.
      await holder.query('SELECT id FROM videos WHERE id = $1 FOR UPDATE', [
        draft.id,
      ]);

      const started = Date.now();
      const res = await completeUpload(ownerToken, draft.id).expect(409);

      expect((res.body as ErrorResponse).error).toBe('UPLOAD_IN_PROGRESS');
      expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }
    const stillDraft = await getVideo(ownerToken, draft.slug).expect(200);
    expect((stillDraft.body as VideoResponse).status).toBe('rascunho');
  }, 30_000);

  // 4. DELETE /videos/:id/upload

  it('abort-upload-removes-draft', async () => {
    const draft = await createVideo(ownerToken, SMALL_VIDEO_BYTES);

    const res = await request(app.getHttpServer())
      .delete(`/videos/${draft.id}/upload`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(204);
    expect(res.text).toBe('');

    const after = await getVideo(ownerToken, draft.slug).expect(404);
    expect((after.body as ErrorResponse).error).toBe('VIDEO_NOT_FOUND');
  });

  // 5. GET /videos/:slug

  it('get-video-owner-only', async () => {
    const draft = await createVideo(ownerToken, SMALL_VIDEO_BYTES);

    const res = await getVideo(ownerToken, draft.slug).expect(200);
    const body = res.body as VideoResponse;
    expect(body).toMatchObject({
      id: draft.id,
      slug: draft.slug,
      status: 'rascunho',
      original_filename: 'aula.mp4',
    });
    for (const key of [
      'size_bytes',
      'duration_seconds',
      'width',
      'height',
      'video_codec',
      'audio_codec',
      'container_format',
      'bitrate',
      'mime_type',
      'playback_compatible',
      'failure_reason',
      'created_at',
      'updated_at',
    ]) {
      expect(body).toHaveProperty(key);
    }

    const foreign = await getVideo(otherToken, draft.slug).expect(404);
    expect((foreign.body as ErrorResponse).error).toBe('VIDEO_NOT_FOUND');
  });

  // 6. OpenAPI

  it('openapi-documents-video-routes', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/docs-json')
      .expect(200);
    const exported = JSON.parse(
      readFileSync(join(process.cwd(), 'openapi.json'), 'utf8'),
    ) as { paths: OpenApiPaths };

    for (const paths of [
      (res.body as { paths: OpenApiPaths }).paths,
      exported.paths,
    ]) {
      for (const [path, method, errorStatuses] of DOCUMENTED_ERRORS) {
        const operation = paths[path]?.[method];
        expect(operation).toBeDefined();
        for (const status of errorStatuses) {
          expect(
            operation.responses[status]?.content?.['application/json']?.schema,
          ).toEqual(ERROR_ENVELOPE_REF);
        }
      }
    }
  });
});
