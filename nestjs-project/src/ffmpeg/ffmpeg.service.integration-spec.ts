import type { ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdtemp, readFile, rm, stat } from 'fs/promises';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { FfmpegModule } from './ffmpeg.module';
import { FfmpegService } from './ffmpeg.service';
import { ProbeParseError } from './ffprobe-parser';
import { ProcessFailedError } from './process-runner';

jest.setTimeout(30000);

const execFileAsync = promisify(execFile);

const MINIO_ENDPOINT = 'http://minio:9000';
const PREFIX = `it-ffmpeg/${randomUUID()}/`;
const VIDEO_KEY = `${PREFIX}sample.mp4`;
const TEXT_KEY = `${PREFIX}not-a-video.txt`;

function testStorageConfig(): ConfigType<typeof storageConfig> {
  return {
    internalEndpoint: MINIO_ENDPOINT,
    publicEndpoint: MINIO_ENDPOINT,
    region: process.env.STORAGE_REGION ?? 'us-east-1',
    accessKeyId: process.env.STORAGE_ACCESS_KEY!,
    secretAccessKey: process.env.STORAGE_SECRET_KEY!,
    bucket: 'streamtube-storage-it',
    internalUrlTtlSeconds: 21600,
    publicUrlTtlSeconds: 900,
  };
}

/** 3 s, 320x240, H.264 + AAC. The default mp4 muxer writes `moov` after `mdat`. */
async function generateFixture(outputPath: string): Promise<void> {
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

/** Top-level MP4 box types, in file order. */
function topLevelBoxes(data: Buffer): string[] {
  const types: string[] = [];
  let offset = 0;
  while (offset + 8 <= data.length) {
    let size = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    if (size === 1) {
      size = Number(data.readBigUInt64BE(offset + 8));
    } else if (size === 0) {
      size = data.length - offset;
    }
    types.push(type);
    if (size < 8) break;
    offset += size;
  }
  return types;
}

async function isProcessRunning(pattern: string): Promise<boolean> {
  try {
    await execFileAsync('pgrep', ['-f', pattern]);
    return true;
  } catch {
    return false;
  }
}

describe('FfmpegService (integration, ffmpeg + MinIO)', () => {
  let module: TestingModule;
  let ffmpeg: FfmpegService;
  let storage: StorageService;
  let workDir: string;
  let fixture: Buffer;
  let videoUrl: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'ffmpeg-it-'));
    const fixturePath = join(workDir, 'sample.mp4');
    await generateFixture(fixturePath);
    fixture = await readFile(fixturePath);

    module = await Test.createTestingModule({
      imports: [FfmpegModule, StorageModule],
    })
      .overrideProvider(storageConfig.KEY)
      .useValue(testStorageConfig())
      .compile();
    await module.init();
    ffmpeg = module.get(FfmpegService);
    storage = module.get(StorageService);

    await storage.putObject(VIDEO_KEY, fixture, 'video/mp4');
    await storage.putObject(
      TEXT_KEY,
      Buffer.from('this is not a video\n'.repeat(100)),
      'text/plain',
    );
    videoUrl = await storage.presignInternalGet(VIDEO_KEY);
  });

  afterAll(async () => {
    await storage?.deleteObject(VIDEO_KEY);
    await storage?.deleteObject(TEXT_KEY);
    await module?.close();
    await rm(workDir, { recursive: true, force: true });
  });

  describe('probe', () => {
    it('should read the metadata of the fixture through the internal presigned URL', async () => {
      const result = await ffmpeg.probe(videoUrl, new AbortController().signal);

      expect(result).toMatchObject({
        video_codec: 'h264',
        audio_codec: 'aac',
        width: 320,
        height: 240,
      });
      expect(result.duration_seconds).toBeGreaterThanOrEqual(2.9);
      expect(result.duration_seconds).toBeLessThanOrEqual(3.1);
      expect(result.container_format).toContain('mp4');
      expect(result.bitrate).toBeGreaterThan(0);
    });

    it('should reject when the object is not a video', async () => {
      const textUrl = await storage.presignInternalGet(TEXT_KEY);

      const error: unknown = await ffmpeg
        .probe(textUrl, new AbortController().signal)
        .catch((e: unknown) => e);

      expect(
        error instanceof ProcessFailedError || error instanceof ProbeParseError,
      ).toBe(true);
    });
  });

  describe('extractThumbnail', () => {
    it('should write a non-empty JPEG at the requested path', async () => {
      const outputPath = join(workDir, 'thumbnail.jpg');

      await ffmpeg.extractThumbnail(
        videoUrl,
        1,
        outputPath,
        new AbortController().signal,
      );

      const jpeg = await readFile(outputPath);
      expect(jpeg.length).toBeGreaterThan(0);
      expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    });
  });

  describe('remuxFaststart', () => {
    it('should write an MP4 with moov before mdat', async () => {
      const outputPath = join(workDir, 'playback.mp4');
      const original = topLevelBoxes(fixture);
      expect(original.indexOf('moov')).toBeGreaterThan(
        original.indexOf('mdat'),
      );

      await ffmpeg.remuxFaststart(
        videoUrl,
        outputPath,
        new AbortController().signal,
      );

      const boxes = topLevelBoxes(await readFile(outputPath));
      expect(boxes).toContain('moov');
      expect(boxes).toContain('mdat');
      expect(boxes.indexOf('moov')).toBeLessThan(boxes.indexOf('mdat'));
      expect((await stat(outputPath)).size).toBeGreaterThan(0);
    });

    describe('when the signal aborts while ffmpeg is reading', () => {
      let server: Server;
      let stalledUrl: string;
      const marker = randomUUID();
      let requestReceived: Promise<void>;

      beforeAll(async () => {
        let onRequest!: () => void;
        requestReceived = new Promise((resolve) => (onRequest = resolve));
        // Sends the start of the file and never finishes, so ffmpeg blocks.
        server = createServer((_req, res) => {
          res.writeHead(200, {
            'Content-Type': 'video/mp4',
            'Content-Length': String(fixture.length),
          });
          res.write(fixture.subarray(0, 4096));
          onRequest();
        });
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve),
        );
        const { port } = server.address() as AddressInfo;
        stalledUrl = `http://127.0.0.1:${port}/${marker}.mp4`;
      });

      afterAll(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      });

      it('should kill ffmpeg and reject with AbortError in under 2 s', async () => {
        const controller = new AbortController();
        const outputPath = join(workDir, 'aborted.mp4');
        const promise = ffmpeg.remuxFaststart(
          stalledUrl,
          outputPath,
          controller.signal,
        );
        await requestReceived;
        expect(await isProcessRunning(marker)).toBe(true);

        const startedAt = Date.now();
        controller.abort();

        await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
        expect(Date.now() - startedAt).toBeLessThan(2000);
        expect(await isProcessRunning(marker)).toBe(false);
      });
    });
  });
});
