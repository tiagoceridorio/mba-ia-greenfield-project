import { getQueueToken } from '@nestjs/bullmq';
import type { ConfigType } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { parse } from 'dotenv';
import { readFileSync } from 'fs';
import { join } from 'path';
import request from 'supertest';
import { DataSource } from 'typeorm';
import storageConfig from '../src/config/storage.config';
import { StorageService } from '../src/storage/storage.service';
import { VideoStatus } from '../src/videos/entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from '../src/videos/queue/video-queue.constants';
import {
  originalObjectKey,
  playbackObjectKey,
  thumbnailObjectKey,
} from '../src/videos/videos.constants';
import { createE2eApp, type E2eApp } from './support/e2e-app';
import {
  createMp4Fixture,
  createUnreadableFixture,
  type VideoFixture,
} from './support/video-fixture';
import type {
  PartUrlResponse,
  VideoResponse,
  VideoStatusResponse,
  VideoUploadSessionResponse,
} from './types/video-responses';

/**
 * Full flow against the Compose infrastructure: the jobs are processed by the
 * running `video-worker` container (phase-03-videos/TD-15 C). It is the only
 * suite on the development resources — database, bucket and queue prefix that
 * the container reads from `.env` — instead of the test ones set by
 * `src/test/setup-test-env.ts`. Those resources hold development data, so the
 * suite never wipes tables or queues: it creates its own user and, in
 * `afterAll`, removes only its own videos, objects, multiparts, jobs, channel,
 * user and tokens.
 */
const WORKER_RESOURCE_KEYS = ['DB_NAME', 'STORAGE_BUCKET', 'QUEUE_PREFIX'];

/**
 * Points the API at the resources the `video-worker` container uses: the
 * values of `.env`, or the config defaults when a key is absent there.
 */
function useWorkerResources(): void {
  const workerEnv = parse(readFileSync(join(__dirname, '..', '.env')));
  for (const key of WORKER_RESOURCE_KEYS) {
    if (workerEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = workerEnv[key];
    }
  }
}

const PROCESSING_DEADLINE_MS = 120_000;
const POLL_INTERVAL_MS = 1_000;
const MAX_API_BODY_BYTES = 1024;
const UNREADABLE_FIXTURE_BYTES = 1_048_576;
const RANGE_BYTES = 1024;
const JPEG_SOI = Buffer.from([0xff, 0xd8, 0xff]);
const TERMINAL_STATUSES: string[] = [VideoStatus.PRONTO, VideoStatus.ERRO];

interface UploadedVideo {
  session: VideoUploadSessionResponse;
  partUrls: PartUrlResponse[];
  completed: VideoStatusResponse;
}

describe('Video upload flow with the worker container (e2e)', () => {
  let e2e: E2eApp;
  let dataSource: DataSource;
  let storage: StorageService;
  let processingQueue: Queue;
  let storageOrigin: string;
  let token: string;
  const email = `flow_${randomUUID()}@example.com`;
  let mp4Fixture: VideoFixture;
  let unreadableFixture: VideoFixture;
  const createdVideoIds: string[] = [];
  const createdSlugs: string[] = [];

  function api() {
    return request(e2e.app.getHttpServer());
  }

  /** Draft → part URLs → PUT of each part straight to the storage → complete. */
  async function uploadVideo(
    fixture: VideoFixture,
    filename: string,
  ): Promise<UploadedVideo> {
    const draftRes = await api()
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename,
        size_bytes: fixture.bytes.length,
        mime_type: 'video/mp4',
      })
      .expect(201);
    const session = draftRes.body as VideoUploadSessionResponse;
    createdVideoIds.push(session.id);
    createdSlugs.push(session.slug);

    const partUrls: PartUrlResponse[] = [];
    for (let partNumber = 1; partNumber <= session.part_count; partNumber++) {
      const partRes = await api()
        .post(`/videos/${session.id}/part-urls`)
        .set('Authorization', `Bearer ${token}`)
        .send({ part_number: partNumber })
        .expect(201);
      const part = partRes.body as PartUrlResponse;
      partUrls.push(part);

      const start = (partNumber - 1) * session.part_size;
      const body = fixture.bytes.subarray(start, start + part.content_length);
      expect(body).toHaveLength(part.content_length);
      const put = await fetch(part.url, {
        method: 'PUT',
        body: new Uint8Array(body),
      });
      expect(put.status).toBe(200);
    }

    const completeRes = await api()
      .post(`/videos/${session.id}/upload/complete`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    return {
      session,
      partUrls,
      completed: completeRes.body as VideoStatusResponse,
    };
  }

  /** Polls `GET /videos/:slug` until `pronto`/`erro` or the deadline. */
  async function waitForTerminalStatus(slug: string): Promise<VideoResponse> {
    const deadline = Date.now() + PROCESSING_DEADLINE_MS;
    let video: VideoResponse;
    do {
      const res = await api()
        .get(`/videos/${slug}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      video = res.body as VideoResponse;
      if (TERMINAL_STATUSES.includes(video.status)) {
        return video;
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    } while (Date.now() < deadline);
    throw new Error(
      `video ${slug} still "${video.status}" after ${PROCESSING_DEADLINE_MS} ms`,
    );
  }

  /** Follows the 302 of a media route to the storage. */
  async function fetchMedia(
    slug: string,
    route: 'stream' | 'download' | 'thumbnail',
    headers: Record<string, string> = {},
  ): Promise<{ location: URL; response: Response; body: Buffer }> {
    const res = await api()
      .get(`/videos/${slug}/${route}`)
      .set('Authorization', `Bearer ${token}`)
      .redirects(0)
      .expect(302);
    const location = new URL(res.headers.location);
    const response = await fetch(location, { headers });
    return {
      location,
      response,
      body: Buffer.from(await response.arrayBuffer()),
    };
  }

  /** Deletes only the rows of this suite's user, children first. */
  async function removeOwnRows(): Promise<void> {
    await dataSource.transaction(async (manager) => {
      const users = await manager.query<{ id: string }[]>(
        'SELECT "id" FROM "users" WHERE "email" = $1',
        [email],
      );
      for (const { id: userId } of users) {
        await manager.query(
          'DELETE FROM "videos" WHERE "channel_id" IN (SELECT "id" FROM "channels" WHERE "user_id" = $1)',
          [userId],
        );
        await manager.query(
          'DELETE FROM "refresh_tokens" WHERE "user_id" = $1',
          [userId],
        );
        await manager.query(
          'DELETE FROM "verification_tokens" WHERE "user_id" = $1',
          [userId],
        );
        await manager.query('DELETE FROM "channels" WHERE "user_id" = $1', [
          userId,
        ]);
        await manager.query('DELETE FROM "users" WHERE "id" = $1', [userId]);
      }
    });
  }

  beforeAll(async () => {
    useWorkerResources();
    [mp4Fixture, unreadableFixture] = await Promise.all([
      createMp4Fixture(),
      createUnreadableFixture(UNREADABLE_FIXTURE_BYTES),
    ]);

    e2e = await createE2eApp();
    dataSource = e2e.app.get(DataSource);
    storage = e2e.app.get(StorageService);
    processingQueue = e2e.app.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    storageOrigin = new URL(
      e2e.app.get<ConfigType<typeof storageConfig>>(storageConfig.KEY)
        .publicEndpoint,
    ).origin;

    // The API never consumes jobs; without the container nothing would run.
    if ((await processingQueue.getWorkersCount()) === 0) {
      throw new Error(
        `no worker on queue "${VIDEO_PROCESSING_QUEUE}" — start it with "docker compose up -d video-worker"`,
      );
    }

    token = await e2e.createConfirmedUser(email);
  }, 60_000);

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
    // Shared queue: only this suite's jobs go (the job id is the video id).
    for (const id of createdVideoIds) {
      await processingQueue?.remove(id);
    }
    if (dataSource) {
      await removeOwnRows();
    }
    await e2e?.close();
    await mp4Fixture?.remove();
    await unreadableFixture?.remove();
  });

  it('uploaded-video-is-processed-and-served-from-the-storage', async () => {
    const uploaded = await uploadVideo(mp4Fixture, 'aula.mp4');

    expect(uploaded.session.part_count).toBeGreaterThanOrEqual(2);
    expect(uploaded.session.part_count).toBe(
      Math.ceil(mp4Fixture.bytes.length / uploaded.session.part_size),
    );
    for (const part of uploaded.partUrls) {
      expect(new URL(part.url).origin).toBe(storageOrigin);
    }
    expect(uploaded.completed.status).toBe(VideoStatus.PROCESSANDO);

    const original = await storage.headObject(
      originalObjectKey(uploaded.session.id),
    );
    expect(original.contentLength).toBe(mp4Fixture.bytes.length);

    const video = await waitForTerminalStatus(uploaded.session.slug);
    expect(video).toMatchObject({
      status: VideoStatus.PRONTO,
      width: 640,
      height: 360,
      video_codec: 'h264',
      audio_codec: 'aac',
      size_bytes: mp4Fixture.bytes.length,
      playback_compatible: true,
      failure_reason: null,
    });
    expect(video.duration_seconds).toBeGreaterThan(4);
    expect(video.duration_seconds).toBeLessThanOrEqual(6);

    const stream = await fetchMedia(video.slug, 'stream', {
      Range: `bytes=0-${RANGE_BYTES - 1}`,
    });
    expect(stream.location.origin).toBe(storageOrigin);
    expect(stream.response.status).toBe(206);
    expect(stream.body).toHaveLength(RANGE_BYTES);

    const download = await fetchMedia(video.slug, 'download');
    expect(download.response.status).toBe(200);
    expect(download.body.equals(mp4Fixture.bytes)).toBe(true);

    const thumbnail = await fetchMedia(video.slug, 'thumbnail');
    expect(thumbnail.response.status).toBe(200);
    expect(thumbnail.response.headers.get('content-type')).toBe('image/jpeg');
    expect(thumbnail.body.length).toBeGreaterThan(JPEG_SOI.length);
    expect(thumbnail.body.subarray(0, JPEG_SOI.length).equals(JPEG_SOI)).toBe(
      true,
    );

    // No video byte goes through the API: every request it got is small.
    const largeRequests = e2e.receivedRequests.filter(
      (req) => req.bodyBytes > MAX_API_BODY_BYTES,
    );
    expect(largeRequests).toEqual([]);
  }, 180_000);

  it('unreadable-file-ends-in-erro-with-failure-reason', async () => {
    const uploaded = await uploadVideo(unreadableFixture, 'quebrado.mp4');
    expect(uploaded.completed.status).toBe(VideoStatus.PROCESSANDO);

    const video = await waitForTerminalStatus(uploaded.session.slug);

    expect(video).toMatchObject({
      status: VideoStatus.ERRO,
      failure_reason: 'PROBE_FAILED',
      playback_compatible: null,
    });
    expect(
      e2e.receivedRequests.every((req) => req.bodyBytes <= MAX_API_BODY_BYTES),
    ).toBe(true);
    // Both videos uploaded by this suite got their own slug.
    expect(createdSlugs).toHaveLength(2);
    expect(new Set(createdSlugs).size).toBe(createdSlugs.length);
  }, 180_000);
});
