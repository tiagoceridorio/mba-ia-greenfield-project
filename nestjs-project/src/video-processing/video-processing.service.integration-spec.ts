import { getQueueToken } from '@nestjs/bullmq';
import type { ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { execFile } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { access, mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Queue } from 'bullmq';
import { DataSource, type Repository } from 'typeorm';
import { promisify } from 'util';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import { QueueModule } from '../queue/queue.module';
import { MediaNotFoundException } from '../storage/storage.exceptions';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import {
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/queue/video-queue.constants';
import {
  originalObjectKey,
  playbackObjectKey,
  thumbnailObjectKey,
} from '../videos/videos.constants';
import { VideoProcessingFailure } from './video-processing.failure';
import { VideoProcessingModule } from './video-processing.module';
import { VideoProcessingService } from './video-processing.service';

jest.setTimeout(60000);

const execFileAsync = promisify(execFile);

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const MINIO_ENDPOINT = 'http://minio:9000';
const ATTEMPTS_MADE = 1;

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
 * `VideoProcessingModule` imports the queues and registers the sweeper
 * scheduler on init: own prefix, so the `video-worker` container never sees it.
 */
const TEST_QUEUE_CONFIG: ConfigType<typeof queueConfig> = {
  host: 'valkey',
  port: 6379,
  prefix: `streamtube-it-processing-${randomUUID()}`,
};

/** 3 s, 320x240, H.264 + AAC in MP4 (`moov` after `mdat`). */
async function generateH264Fixture(outputPath: string): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=320x240:rate=25:duration=3',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    '-y',
    outputPath,
  ]);
}

/** 2 s, 160x120, VP9 + Opus in WebM: valid video that browsers-in-MP4 rules reject. */
async function generateVp9Fixture(outputPath: string): Promise<void> {
  await execFileAsync('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=160x120:rate=25:duration=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2',
    '-c:v',
    'libvpx-vp9',
    '-deadline',
    'realtime',
    '-cpu-used',
    '8',
    '-b:v',
    '200k',
    '-c:a',
    'libopus',
    '-shortest',
    '-f',
    'webm',
    '-y',
    outputPath,
  ]);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe('VideoProcessingService (integration — Postgres, MinIO, ffmpeg)', () => {
  let module: TestingModule;
  let service: VideoProcessingService;
  let storage: StorageService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let workDir: string;
  let scratchRoot: string;
  let h264Fixture: Buffer;
  let vp9Fixture: Buffer;
  const createdVideoIds: string[] = [];

  async function createChannel(): Promise<Channel> {
    const user = await dataSource.getRepository(User).save({
      email: `processing_${randomUUID()}@example.com`,
      password: 'hashed',
    });
    return dataSource.getRepository(Channel).save({
      name: 'processing',
      nickname: `proc_${randomBytes(6).toString('hex')}`,
      user_id: user.id,
    });
  }

  /** A video row whose original object already sits in the bucket. */
  async function createVideo(
    status: VideoStatus,
    original: Buffer,
    contentType: string,
  ): Promise<Video> {
    const channel = await createChannel();
    const id = randomUUID();
    createdVideoIds.push(id);
    const video = await videoRepository.save({
      id,
      channel_id: channel.id,
      slug: randomBytes(8).toString('base64url').slice(0, 11),
      status,
      original_filename: 'clip',
      declared_size_bytes: original.length,
      original_key: originalObjectKey(id),
      processing_started_at:
        status === VideoStatus.PROCESSANDO ? new Date() : null,
    });
    await storage.putObject(video.original_key, original, contentType);
    return video;
  }

  async function objectExists(key: string): Promise<boolean> {
    try {
      await storage.headObject(key);
      return true;
    } catch (error) {
      if (error instanceof MediaNotFoundException) return false;
      throw error;
    }
  }

  function scratchPathOf(videoId: string): string {
    return join(scratchRoot, `${videoId}-${ATTEMPTS_MADE}`);
  }

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'processing-it-'));
    scratchRoot = join(workDir, 'scratch');
    await generateH264Fixture(join(workDir, 'h264.mp4'));
    await generateVp9Fixture(join(workDir, 'vp9.webm'));
    h264Fixture = await readFile(join(workDir, 'h264.mp4'));
    vp9Fixture = await readFile(join(workDir, 'vp9.webm'));

    module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        QueueModule,
        VideoProcessingModule,
      ],
    })
      .overrideProvider(queueConfig.KEY)
      .useValue(TEST_QUEUE_CONFIG)
      .overrideProvider(storageConfig.KEY)
      .useValue(TEST_STORAGE_CONFIG)
      .overrideProvider(videoConfig.KEY)
      .useValue({
        scratchDir: scratchRoot,
        sweepIntervalMs: 900000,
      } as ConfigType<typeof videoConfig>)
      .compile();
    await module.init();

    service = module.get(VideoProcessingService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    for (const id of createdVideoIds) {
      await storage.deleteObject(originalObjectKey(id));
      await storage.deleteObject(playbackObjectKey(id));
      await storage.deleteObject(thumbnailObjectKey(id));
    }
    for (const name of [VIDEO_PROCESSING_QUEUE, VIDEO_MAINTENANCE_QUEUE]) {
      await module?.get<Queue>(getQueueToken(name)).obliterate({ force: true });
    }
    if (dataSource) {
      await cleanAllTables(dataSource);
    }
    await module?.close();
    await rm(workDir, { recursive: true, force: true });
  });

  it('should turn an H.264/AAC video into pronto with a faststart rendition and a thumbnail', async () => {
    const video = await createVideo(
      VideoStatus.PROCESSANDO,
      h264Fixture,
      'video/mp4',
    );

    await service.process(
      video.id,
      ATTEMPTS_MADE,
      new AbortController().signal,
    );

    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    expect(saved).toMatchObject({
      status: VideoStatus.PRONTO,
      width: 320,
      height: 240,
      video_codec: 'h264',
      audio_codec: 'aac',
      size_bytes: h264Fixture.length,
      mime_type: 'video/mp4',
      playback_compatible: true,
      playback_key: playbackObjectKey(video.id),
      thumbnail_key: thumbnailObjectKey(video.id),
      failure_reason: null,
    });
    expect(saved.duration_seconds).toBeCloseTo(3, 0);
    expect(saved.container_format).toContain('mp4');
    expect(saved.bitrate).toBeGreaterThan(0);

    const playback = await storage.headObject(playbackObjectKey(video.id));
    expect(playback.contentType).toBe('video/mp4');
    expect(playback.contentLength).toBeGreaterThan(0);
    const thumbnail = await storage.headObject(thumbnailObjectKey(video.id));
    expect(thumbnail.contentType).toBe('image/jpeg');
    expect(thumbnail.contentLength).toBeGreaterThan(0);

    expect(await pathExists(scratchPathOf(video.id))).toBe(false);
  });

  it('should serve a VP9/Opus WebM as is: pronto, playback_compatible false, thumbnail only', async () => {
    const video = await createVideo(
      VideoStatus.PROCESSANDO,
      vp9Fixture,
      'video/webm',
    );

    await service.process(
      video.id,
      ATTEMPTS_MADE,
      new AbortController().signal,
    );

    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    expect(saved).toMatchObject({
      status: VideoStatus.PRONTO,
      video_codec: 'vp9',
      audio_codec: 'opus',
      width: 160,
      height: 120,
      playback_compatible: false,
      playback_key: null,
      mime_type: 'video/webm',
      thumbnail_key: thumbnailObjectKey(video.id),
    });
    expect(await objectExists(thumbnailObjectKey(video.id))).toBe(true);
    expect(await objectExists(playbackObjectKey(video.id))).toBe(false);
    expect(await pathExists(scratchPathOf(video.id))).toBe(false);
  });

  it('should reject a non-video object with PROBE_FAILED and leave the status alone', async () => {
    const video = await createVideo(
      VideoStatus.PROCESSANDO,
      Buffer.from('this is not a video\n'.repeat(100)),
      'video/mp4',
    );

    const result = service.process(
      video.id,
      ATTEMPTS_MADE,
      new AbortController().signal,
    );

    await expect(result).rejects.toBeInstanceOf(VideoProcessingFailure);
    await expect(result).rejects.toMatchObject({ reason: 'PROBE_FAILED' });
    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    expect(saved.status).toBe(VideoStatus.PROCESSANDO);
    expect(saved.failure_reason).toBeNull();
    expect(await objectExists(thumbnailObjectKey(video.id))).toBe(false);
    expect(await pathExists(scratchPathOf(video.id))).toBe(false);
  });

  it.each([VideoStatus.PRONTO, VideoStatus.RASCUNHO])(
    'should leave a video in %s untouched, in the database and in the bucket',
    async (status) => {
      const video = await createVideo(status, h264Fixture, 'video/mp4');
      const before = await videoRepository.findOneByOrFail({ id: video.id });

      await service.process(
        video.id,
        ATTEMPTS_MADE,
        new AbortController().signal,
      );

      const after = await videoRepository.findOneByOrFail({ id: video.id });
      expect(after).toEqual(before);
      expect(await objectExists(playbackObjectKey(video.id))).toBe(false);
      expect(await objectExists(thumbnailObjectKey(video.id))).toBe(false);
      expect(await pathExists(scratchPathOf(video.id))).toBe(false);
    },
  );
});
