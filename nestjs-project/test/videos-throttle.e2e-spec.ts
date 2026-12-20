import { getQueueToken } from '@nestjs/bullmq';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import {
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../src/videos/queue/video-queue.constants';
import { VIDEOS_THROTTLE } from '../src/videos/videos.constants';
import { createE2eApp, type E2eApp } from './support/e2e-app';
import type { VideoUploadSessionResponse } from './types/video-responses';

/** 10 GB: 160 parts of 64 MiB in production (more with the e2e part size). */
const MAX_VIDEO_BYTES = 10737418240;
/** Parts a 10 GB upload signs with the production part size (64 MiB). */
const PARTS_OF_A_10GB_UPLOAD = 160;
/** Global limit of the ThrottlerModule (AuthModule), still applied to /auth. */
const AUTH_LIMIT = 10;

/**
 * Runs the API with the real global ThrottlerGuard (AppModule → AuthModule,
 * APP_GUARD) and its in-memory storage; nothing is overridden or skipped.
 */
describe('Rate limiting of /videos and /auth (e2e, real ThrottlerGuard)', () => {
  let e2e: E2eApp;
  let dataSource: DataSource;
  let storage: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let token: string;
  const createdVideoIds: string[] = [];

  beforeAll(async () => {
    // Own bucket and queue prefix, so the run never touches development data.
    process.env.STORAGE_BUCKET = 'streamtube-videos-e2e';
    process.env.QUEUE_PREFIX = `streamtube-e2e-throttle-${randomUUID()}`;
    e2e = await createE2eApp();
    dataSource = e2e.app.get(DataSource);
    storage = e2e.app.get(StorageService);
    throttlerStorage = e2e.app.get<ThrottlerStorageService>(ThrottlerStorage);
    await cleanAllTables(dataSource);
  }, 30000);

  beforeEach(async () => {
    // Clears the throttler storage before registering, so every test starts
    // with empty counters.
    token = await e2e.createConfirmedUser(`throttle_${randomUUID()}@ex.com`);
  });

  afterAll(async () => {
    if (storage) {
      for (const id of createdVideoIds) {
        for (const upload of await storage.listMultipartUploads(
          `videos/${id}/`,
        )) {
          await storage.abortMultipartUpload(upload.key, upload.uploadId);
        }
      }
    }
    for (const queueName of [VIDEO_PROCESSING_QUEUE, VIDEO_MAINTENANCE_QUEUE]) {
      await e2e?.app
        .get<Queue>(getQueueToken(queueName))
        .obliterate({ force: true });
    }
    if (dataSource) {
      await cleanAllTables(dataSource);
    }
    await e2e?.close();
  });

  function signPart(id: string, partNumber: number) {
    return request(e2e.app.getHttpServer())
      .post(`/videos/${id}/part-urls`)
      .set('Authorization', `Bearer ${token}`)
      .send({ part_number: partNumber });
  }

  it('signs every part of a 10 GB upload in a row without 429, up to the videos limit', async () => {
    const draftRes = await request(e2e.app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'aula-10gb.mp4',
        size_bytes: MAX_VIDEO_BYTES,
        mime_type: 'video/mp4',
      })
      .expect(201);
    const draft = draftRes.body as VideoUploadSessionResponse;
    createdVideoIds.push(draft.id);
    expect(draft.part_count).toBeGreaterThanOrEqual(VIDEOS_THROTTLE.LIMIT);

    const statuses: number[] = [];
    for (let part = 1; part <= VIDEOS_THROTTLE.LIMIT; part++) {
      statuses.push((await signPart(draft.id, part)).status);
    }

    expect(statuses.slice(0, PARTS_OF_A_10GB_UPLOAD + 1)).toEqual(
      Array<number>(PARTS_OF_A_10GB_UPLOAD + 1).fill(201),
    );
    expect(statuses.filter((status) => status !== 201)).toEqual([]);

    // The videos limit is a real limit, not the absence of one.
    await signPart(draft.id, VIDEOS_THROTTLE.LIMIT + 1).expect(429);
  }, 120000);

  it('keeps the global 10 requests per minute on the auth routes', async () => {
    throttlerStorage.storage.clear();

    for (let i = 0; i < AUTH_LIMIT; i++) {
      await request(e2e.app.getHttpServer())
        .post('/auth/forgot-password')
        .send({ email: 'throttle-auth@example.com' })
        .expect(204);
    }

    await request(e2e.app.getHttpServer())
      .post('/auth/forgot-password')
      .send({ email: 'throttle-auth@example.com' })
      .expect(429);
  });

  it('documents the 429 of the videos routes in the exported openapi.json', () => {
    const exported = JSON.parse(
      readFileSync(join(process.cwd(), 'openapi.json'), 'utf8'),
    ) as {
      paths: Record<string, Record<string, { responses: object }>>;
    };

    expect(
      exported.paths['/videos/{id}/part-urls'].post.responses,
    ).toHaveProperty('429');
  });
});
