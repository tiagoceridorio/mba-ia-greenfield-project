import { getQueueToken } from '@nestjs/bullmq';
import type { ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { execFile } from 'child_process';
import { randomBytes, randomUUID } from 'crypto';
import { access, mkdtemp, readdir, readFile, rm } from 'fs/promises';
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
import { FfmpegService } from '../ffmpeg/ffmpeg.service';
import { VIDEO_PROCESSING_FAILURE_REASONS } from './video-processing.constants';
import { VideoProcessingFailure } from './video-processing.failure';
import { VideoProcessingModule } from './video-processing.module';
import {
  type ProcessingClaim,
  VideoProcessingService,
} from './video-processing.service';

jest.setTimeout(60000);

const execFileAsync = promisify(execFile);

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const MINIO_ENDPOINT = 'http://minio:9000';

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

/** `VIDEO_PROCESSING_TIMEOUT_MS` of this suite (the development default, 2 h). */
const PROCESSING_TIMEOUT_MS = 7_200_000;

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

  /** Scratch directories of the video still on disk (any run). */
  async function scratchDirsOf(videoId: string): Promise<string[]> {
    if (!(await pathExists(scratchRoot))) return [];
    return (await readdir(scratchRoot)).filter((entry) =>
      entry.startsWith(`${videoId}-`),
    );
  }

  /** The column is `select: false`. */
  async function ownershipOf(videoId: string): Promise<{
    status: VideoStatus;
    processing_token: string | null;
    processing_started_at: Date | null;
  }> {
    return videoRepository.findOneOrFail({
      where: { id: videoId },
      select: {
        id: true,
        status: true,
        processing_token: true,
        processing_started_at: true,
      },
    });
  }

  /** What the consumer does for one delivery of the job. */
  async function claimAndProcess(videoId: string): Promise<boolean | null> {
    const claim = await service.claim(videoId);
    if (!claim) return null;
    return service.process(claim, new AbortController().signal);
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
        processingTimeoutMs: PROCESSING_TIMEOUT_MS,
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

  afterEach(() => {
    jest.restoreAllMocks();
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

    await expect(claimAndProcess(video.id)).resolves.toBe(true);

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

    expect(await scratchDirsOf(video.id)).toEqual([]);
    expect((await ownershipOf(video.id)).processing_token).toBeNull();
  });

  it('should serve a VP9/Opus WebM as is: pronto, playback_compatible false, thumbnail only', async () => {
    const video = await createVideo(
      VideoStatus.PROCESSANDO,
      vp9Fixture,
      'video/webm',
    );

    await expect(claimAndProcess(video.id)).resolves.toBe(true);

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
    expect(await scratchDirsOf(video.id)).toEqual([]);
  });

  it('should reject a non-video object with PROBE_FAILED and leave the status alone', async () => {
    const video = await createVideo(
      VideoStatus.PROCESSANDO,
      Buffer.from('this is not a video\n'.repeat(100)),
      'video/mp4',
    );

    const result = claimAndProcess(video.id);

    await expect(result).rejects.toBeInstanceOf(VideoProcessingFailure);
    await expect(result).rejects.toMatchObject({ reason: 'PROBE_FAILED' });
    const saved = await videoRepository.findOneByOrFail({ id: video.id });
    expect(saved.status).toBe(VideoStatus.PROCESSANDO);
    expect(saved.failure_reason).toBeNull();
    expect(await objectExists(thumbnailObjectKey(video.id))).toBe(false);
    expect(await scratchDirsOf(video.id)).toEqual([]);
  });

  it.each([VideoStatus.PRONTO, VideoStatus.RASCUNHO])(
    'should not claim a video in %s and leave it untouched, in the database and in the bucket',
    async (status) => {
      const video = await createVideo(status, h264Fixture, 'video/mp4');
      const before = await ownershipOf(video.id);

      await expect(service.claim(video.id)).resolves.toBeNull();

      expect(await ownershipOf(video.id)).toEqual(before);
      expect(await objectExists(playbackObjectKey(video.id))).toBe(false);
      expect(await objectExists(thumbnailObjectKey(video.id))).toBe(false);
      expect(await scratchDirsOf(video.id)).toEqual([]);
    },
  );

  it('should not claim a video that no longer exists', async () => {
    await expect(service.claim(randomUUID())).resolves.toBeNull();
  });

  describe('ownership (at-least-once delivery)', () => {
    it('should claim with a fresh token, restart processing_started_at and hand ownership to the latest claimer', async () => {
      const video = await createVideo(
        VideoStatus.PROCESSANDO,
        h264Fixture,
        'video/mp4',
      );
      const stale = new Date(Date.now() - 60 * 60 * 1000);
      await videoRepository.update(video.id, { processing_started_at: stale });

      const first = await service.claim(video.id);
      const afterFirst = await ownershipOf(video.id);
      const second = await service.claim(video.id);
      const afterSecond = await ownershipOf(video.id);

      expect(first).toMatchObject({
        videoId: video.id,
        originalKey: originalObjectKey(video.id),
      });
      expect(second!.token).not.toBe(first!.token);
      expect(afterFirst.processing_token).toBe(first!.token);
      expect(afterFirst.processing_started_at!.getTime()).toBeGreaterThan(
        stale.getTime(),
      );
      expect(afterSecond.processing_token).toBe(second!.token);
      expect(afterSecond.status).toBe(VideoStatus.PROCESSANDO);
    });

    it('should let only the owner win when two runs of the same video process at the same time', async () => {
      const video = await createVideo(
        VideoStatus.PROCESSANDO,
        h264Fixture,
        'video/mp4',
      );
      const signal = new AbortController().signal;
      const first = await service.claim(video.id);
      const second = await service.claim(video.id);

      const outcomes = await Promise.all([
        service.process(first!, signal),
        service.process(second!, signal),
      ]);

      expect(outcomes).toEqual([false, true]);
      const saved = await videoRepository.findOneByOrFail({ id: video.id });
      expect(saved).toMatchObject({
        status: VideoStatus.PRONTO,
        failure_reason: null,
        playback_key: playbackObjectKey(video.id),
        thumbnail_key: thumbnailObjectKey(video.id),
      });
      expect((await ownershipOf(video.id)).processing_token).toBeNull();
      expect(await objectExists(playbackObjectKey(video.id))).toBe(true);
      expect(await objectExists(thumbnailObjectKey(video.id))).toBe(true);
      expect(await scratchDirsOf(video.id)).toEqual([]);
      // The loser can no longer turn the winner's pronto into erro.
      await expect(
        service.markFailed(
          video.id,
          first!.token,
          VIDEO_PROCESSING_FAILURE_REASONS.RETRIES_EXHAUSTED,
        ),
      ).resolves.toBe(false);
      expect(
        (await videoRepository.findOneByOrFail({ id: video.id })).status,
      ).toBe(VideoStatus.PRONTO);
    });

    it('should end with exactly one winner when two deliveries claim and process concurrently', async () => {
      const video = await createVideo(
        VideoStatus.PROCESSANDO,
        h264Fixture,
        'video/mp4',
      );

      const outcomes = await Promise.all([
        claimAndProcess(video.id),
        claimAndProcess(video.id),
      ]);

      expect(outcomes.filter((won) => won === true)).toHaveLength(1);
      expect(
        (await videoRepository.findOneByOrFail({ id: video.id })).status,
      ).toBe(VideoStatus.PRONTO);
      expect(await scratchDirsOf(video.id)).toEqual([]);
    });

    it('should neither mark pronto nor erro from a run whose ownership was taken mid-flight', async () => {
      const video = await createVideo(
        VideoStatus.PROCESSANDO,
        h264Fixture,
        'video/mp4',
      );
      const ffmpeg = module.get(FfmpegService);
      let takeover: ProcessingClaim | null = null;
      jest
        .spyOn(ffmpeg, 'extractThumbnail')
        .mockImplementationOnce(
          async (...args: Parameters<FfmpegService['extractThumbnail']>) => {
            // A second delivery claims the video while this run is working.
            takeover = await service.claim(video.id);
            // Past the `Once`, the spy falls through to the real method.
            return ffmpeg.extractThumbnail(...args);
          },
        );
      const outdated = await service.claim(video.id);

      await expect(
        service.process(outdated!, new AbortController().signal),
      ).resolves.toBe(false);
      await expect(
        service.markFailed(
          video.id,
          outdated!.token,
          VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
        ),
      ).resolves.toBe(false);

      const untouched = await ownershipOf(video.id);
      expect(untouched.status).toBe(VideoStatus.PROCESSANDO);
      expect(untouched.processing_token).toBe(takeover!.token);
      expect(
        (await videoRepository.findOneByOrFail({ id: video.id }))
          .failure_reason,
      ).toBeNull();

      // The current owner still finishes the job.
      await expect(
        service.process(takeover!, new AbortController().signal),
      ).resolves.toBe(true);
      expect(
        (await videoRepository.findOneByOrFail({ id: video.id })).status,
      ).toBe(VideoStatus.PRONTO);
    });

    it('should mark erro with the owning token', async () => {
      const video = await createVideo(
        VideoStatus.PROCESSANDO,
        h264Fixture,
        'video/mp4',
      );
      const claim = await service.claim(video.id);

      await expect(
        service.markFailed(
          video.id,
          claim!.token,
          VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
        ),
      ).resolves.toBe(true);

      const saved = await videoRepository.findOneByOrFail({ id: video.id });
      expect(saved.status).toBe(VideoStatus.ERRO);
      expect(saved.failure_reason).toBe(
        VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED,
      );
      expect((await ownershipOf(video.id)).processing_token).toBeNull();
    });
  });

  describe('deadline', () => {
    it('should not mark pronto when processing_started_at is past the deadline on the database clock', async () => {
      const video = await createVideo(
        VideoStatus.PROCESSANDO,
        h264Fixture,
        'video/mp4',
      );
      const claim = await service.claim(video.id);
      // The claim stamped the database clock; move it one timeout back, as if
      // the deadline passed right before (or during) the final UPDATE. The
      // signal never fires, so only the database can refuse `pronto`.
      await dataSource.query(
        `UPDATE videos SET processing_started_at = processing_started_at - make_interval(secs => $1) WHERE id = $2`,
        [PROCESSING_TIMEOUT_MS / 1000, video.id],
      );

      await expect(
        service.process(claim!, new AbortController().signal),
      ).rejects.toMatchObject({
        name: 'VideoProcessingFailure',
        reason: VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      });

      const row = await ownershipOf(video.id);
      expect(row.status).toBe(VideoStatus.PROCESSANDO);
      expect(row.processing_token).toBe(claim!.token);
      // The consumer then writes `erro` with the same token.
      await expect(
        service.markFailed(
          video.id,
          claim!.token,
          VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
        ),
      ).resolves.toBe(true);
      const failed = await videoRepository.findOneByOrFail({ id: video.id });
      expect(failed.status).toBe(VideoStatus.ERRO);
      expect(failed.thumbnail_key).toBeNull();
    });

    it('should cancel the thumbnail upload and leave the status alone when the deadline passes mid-run', async () => {
      const video = await createVideo(
        VideoStatus.PROCESSANDO,
        h264Fixture,
        'video/mp4',
      );
      const controller = new AbortController();
      const ffmpeg = module.get(FfmpegService);
      jest
        .spyOn(ffmpeg, 'extractThumbnail')
        .mockImplementationOnce(
          async (
            ...[url, offset, output]: Parameters<
              FfmpegService['extractThumbnail']
            >
          ) => {
            // Runs unaware of the signal (past the `Once`, the spy falls
            // through to the real method), then the deadline passes.
            await ffmpeg.extractThumbnail(
              url,
              offset,
              output,
              new AbortController().signal,
            );
            controller.abort();
          },
        );
      const claim = await service.claim(video.id);

      // The consumer turns any failure after the deadline into PROCESSING_TIMEOUT.
      await expect(
        service.process(claim!, controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(await objectExists(thumbnailObjectKey(video.id))).toBe(false);
      expect(
        (await videoRepository.findOneByOrFail({ id: video.id })).status,
      ).toBe(VideoStatus.PROCESSANDO);
      expect(await scratchDirsOf(video.id)).toEqual([]);
    });
  });
});
