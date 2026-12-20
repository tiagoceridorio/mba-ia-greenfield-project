import {
  AbortMultipartUploadCommand,
  DeleteBucketCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomBytes, randomUUID } from 'crypto';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import storageConfig from '../config/storage.config';
import {
  MediaNotFoundException,
  UploadNotFoundException,
} from './storage.exceptions';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

type StorageConfig = ConfigType<typeof storageConfig>;

const MINIO_ENDPOINT = 'http://minio:9000';
const DISTINCT_PUBLIC_ENDPOINT = 'http://storage.public.test:9000';
const FIVE_MIB = 5 * 1024 * 1024;
const PREFIX = `it-storage/${randomUUID()}/`;

function testConfig(overrides: Partial<StorageConfig> = {}): StorageConfig {
  return {
    internalEndpoint: MINIO_ENDPOINT,
    publicEndpoint: MINIO_ENDPOINT,
    region: process.env.STORAGE_REGION ?? 'us-east-1',
    accessKeyId: process.env.STORAGE_ACCESS_KEY!,
    secretAccessKey: process.env.STORAGE_SECRET_KEY!,
    bucket: 'streamtube-storage-it',
    internalUrlTtlSeconds: 21600,
    publicUrlTtlSeconds: 900,
    ...overrides,
  };
}

async function initStorage(config: StorageConfig): Promise<TestingModule> {
  const module = await Test.createTestingModule({ imports: [StorageModule] })
    .overrideProvider(storageConfig.KEY)
    .useValue(config)
    .compile();
  await module.init();
  return module;
}

function rawClient(): S3Client {
  return new S3Client({
    endpoint: MINIO_ENDPOINT,
    forcePathStyle: true,
    region: process.env.STORAGE_REGION ?? 'us-east-1',
    credentials: {
      accessKeyId: process.env.STORAGE_ACCESS_KEY!,
      secretAccessKey: process.env.STORAGE_SECRET_KEY!,
    },
  });
}

async function putPart(
  url: string,
  body: Buffer,
): Promise<{ status: number; etag: string | null }> {
  const response = await fetch(url, {
    method: 'PUT',
    body: new Uint8Array(body),
  });
  await response.arrayBuffer();
  return { status: response.status, etag: response.headers.get('etag') };
}

describe('StorageService (integration, MinIO)', () => {
  let module: TestingModule;
  let storage: StorageService;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    module = await initStorage(testConfig());
    storage = module.get(StorageService);
  });

  afterAll(async () => {
    for (const upload of await storage.listMultipartUploads(PREFIX)) {
      await storage.abortMultipartUpload(upload.key, upload.uploadId);
    }
    for (const key of createdKeys) {
      await storage.deleteObject(key);
    }
    await module.close();
  });

  function newKey(name: string): string {
    const key = `${PREFIX}${randomUUID()}/${name}`;
    createdKeys.push(key);
    return key;
  }

  describe('multipart upload', () => {
    it('completes 2 parts sent through presigned URLs into an object with the summed size', async () => {
      const key = newKey('original');
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      const parts = [randomBytes(FIVE_MIB), randomBytes(1024)];

      const completed: { partNumber: number; etag: string }[] = [];
      for (const [index, body] of parts.entries()) {
        const partNumber = index + 1;
        const url = await storage.presignUploadPart(
          key,
          uploadId,
          partNumber,
          body.length,
        );
        const result = await putPart(url, body);
        expect(result.status).toBe(200);
        completed.push({ partNumber, etag: result.etag! });
      }

      const listed = await storage.listParts(key, uploadId);
      expect(listed.map((part) => [part.partNumber, part.size])).toEqual([
        [1, FIVE_MIB],
        [2, 1024],
      ]);

      await storage.completeMultipartUpload(key, uploadId, completed);

      const metadata = await storage.headObject(key);
      expect(metadata.contentLength).toBe(FIVE_MIB + 1024);
      expect(metadata.contentType).toBe('video/mp4');
    });

    it('rejects a part whose body size differs from the signed content-length', async () => {
      const key = newKey('original');
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      const url = await storage.presignUploadPart(key, uploadId, 1, FIVE_MIB);

      const result = await putPart(url, randomBytes(1024));

      expect(result.status).toBeGreaterThanOrEqual(400);
      expect(result.status).toBeLessThan(500);
      expect(await storage.listParts(key, uploadId)).toEqual([]);
    });

    it('abortMultipartUpload removes the upload from listMultipartUploads', async () => {
      const key = newKey('original');
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      const before = await storage.listMultipartUploads(PREFIX);
      const listed = before.find((upload) => upload.uploadId === uploadId);
      expect(listed?.key).toBe(key);
      expect(listed?.initiated).toBeInstanceOf(Date);

      await storage.abortMultipartUpload(key, uploadId);

      const after = await storage.listMultipartUploads(PREFIX);
      expect(after.map((upload) => upload.uploadId)).not.toContain(uploadId);
    });

    it('listMultipartUploads only returns uploads under the given prefix', async () => {
      const inside = newKey('original');
      const outside = `it-storage-other/${randomUUID()}/original`;
      const insideId = await storage.createMultipartUpload(inside, 'video/mp4');
      const outsideId = await storage.createMultipartUpload(
        outside,
        'video/mp4',
      );

      try {
        const ids = (await storage.listMultipartUploads(PREFIX)).map(
          (upload) => upload.uploadId,
        );

        expect(ids).toContain(insideId);
        expect(ids).not.toContain(outsideId);
      } finally {
        await storage.abortMultipartUpload(outside, outsideId);
      }
    });
  });

  describe('upload that no longer exists (aborted straight in the storage)', () => {
    async function abortedUpload(): Promise<{ key: string; uploadId: string }> {
      const key = newKey('original');
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      const client = rawClient();
      try {
        await client.send(
          new AbortMultipartUploadCommand({
            Bucket: testConfig().bucket,
            Key: key,
            UploadId: uploadId,
          }),
        );
      } finally {
        client.destroy();
      }
      return { key, uploadId };
    }

    it('listParts throws UPLOAD_NOT_FOUND', async () => {
      const { key, uploadId } = await abortedUpload();

      await expect(storage.listParts(key, uploadId)).rejects.toBeInstanceOf(
        UploadNotFoundException,
      );
    });

    it('assertMultipartUploadExists throws UPLOAD_NOT_FOUND, and passes for an open upload', async () => {
      const { key, uploadId } = await abortedUpload();
      const openKey = newKey('original');
      const openId = await storage.createMultipartUpload(openKey, 'video/mp4');

      try {
        await expect(
          storage.assertMultipartUploadExists(key, uploadId),
        ).rejects.toBeInstanceOf(UploadNotFoundException);
        await expect(
          storage.assertMultipartUploadExists(openKey, openId),
        ).resolves.toBeUndefined();
      } finally {
        await storage.abortMultipartUpload(openKey, openId);
      }
    });

    it('completeMultipartUpload throws UPLOAD_NOT_FOUND', async () => {
      const { key, uploadId } = await abortedUpload();

      await expect(
        storage.completeMultipartUpload(key, uploadId, [
          { partNumber: 1, etag: '"etag"' },
        ]),
      ).rejects.toBeInstanceOf(UploadNotFoundException);
    });

    // MinIO answers 204 to aborting an unknown upload (AWS S3 answers
    // NoSuchUpload, which the service translates). Callers that need a 409
    // must call assertMultipartUploadExists first, as VideosService does.
    it('abortMultipartUpload of an unknown upload resolves on MinIO (idempotent)', async () => {
      const { key, uploadId } = await abortedUpload();

      await expect(
        storage.abortMultipartUpload(key, uploadId),
      ).resolves.toBeUndefined();
    });
  });

  describe('objects', () => {
    it('presignPublicGet serves a Range request with 206 and the requested bytes', async () => {
      const key = newKey('playback.mp4');
      const content = randomBytes(1000);
      await storage.putObject(key, content, 'video/mp4');
      const url = await storage.presignPublicGet(key, {
        responseContentType: 'video/mp4',
      });

      const response = await fetch(url, { headers: { Range: 'bytes=0-99' } });
      const body = Buffer.from(await response.arrayBuffer());

      expect(response.status).toBe(206);
      expect(body).toHaveLength(100);
      expect(body.equals(content.subarray(0, 100))).toBe(true);
      expect(response.headers.get('content-type')).toBe('video/mp4');
    });

    it('presignPublicGet applies the response content-disposition override', async () => {
      const key = newKey('playback.mp4');
      await storage.putObject(key, randomBytes(10), 'video/mp4');
      const disposition = 'attachment; filename="video.mp4"';
      const url = await storage.presignPublicGet(key, {
        responseContentDisposition: disposition,
      });

      const response = await fetch(url);
      await response.arrayBuffer();

      expect(response.status).toBe(200);
      expect(response.headers.get('content-disposition')).toBe(disposition);
    });

    it('uploadFile stores a local file and headObject reports its size', async () => {
      const key = newKey('playback.mp4');
      const dir = await mkdtemp(join(tmpdir(), 'storage-it-'));
      const filePath = join(dir, 'playback.mp4');
      await writeFile(filePath, randomBytes(4096));

      try {
        await storage.uploadFile(key, filePath, 'video/mp4');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }

      expect(await storage.headObject(key)).toEqual({
        contentLength: 4096,
        contentType: 'video/mp4',
      });
    });

    it('uploadFile rejects when the signal is already aborted', async () => {
      const key = newKey('playback.mp4');
      const dir = await mkdtemp(join(tmpdir(), 'storage-it-'));
      const filePath = join(dir, 'playback.mp4');
      await writeFile(filePath, randomBytes(4096));
      const controller = new AbortController();
      controller.abort();

      try {
        await expect(
          storage.uploadFile(key, filePath, 'video/mp4', controller.signal),
        ).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('putObject rejects with AbortError and writes nothing when the signal is already aborted', async () => {
      const key = newKey('thumbnail.jpg');
      const controller = new AbortController();
      controller.abort();

      await expect(
        storage.putObject(
          key,
          randomBytes(10),
          'image/jpeg',
          controller.signal,
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      await expect(storage.headObject(key)).rejects.toBeInstanceOf(
        MediaNotFoundException,
      );
    });

    it('headObject rejects with AbortError, not a storage error, when the signal is already aborted', async () => {
      const key = newKey('thumbnail.jpg');
      await storage.putObject(key, randomBytes(10), 'image/jpeg');
      const controller = new AbortController();
      controller.abort();

      await expect(
        storage.headObject(key, controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('deleteObject removes the object', async () => {
      const key = newKey('thumbnail.jpg');
      await storage.putObject(key, randomBytes(10), 'image/jpeg');

      await storage.deleteObject(key);

      await expect(storage.headObject(key)).rejects.toBeInstanceOf(
        MediaNotFoundException,
      );
    });

    it('headObject of a missing key throws MEDIA_NOT_FOUND (404), not the raw S3 error', async () => {
      const key = newKey('never-written.mp4');

      await expect(storage.headObject(key)).rejects.toMatchObject({
        errorCode: 'MEDIA_NOT_FOUND',
        httpStatus: 404,
      });
    });
  });

  describe('signing endpoints', () => {
    let signingModule: TestingModule;
    let signer: StorageService;

    beforeAll(async () => {
      signingModule = await initStorage(
        testConfig({ publicEndpoint: DISTINCT_PUBLIC_ENDPOINT }),
      );
      signer = signingModule.get(StorageService);
    });

    afterAll(async () => {
      await signingModule.close();
    });

    it('signs client URLs with the public host and a 900 s TTL', async () => {
      const urls = [
        await signer.presignUploadPart(`${PREFIX}k`, 'upload-id', 1, FIVE_MIB),
        await signer.presignPublicGet(`${PREFIX}k`),
      ];

      for (const raw of urls) {
        const url = new URL(raw);
        expect(url.host).toBe('storage.public.test:9000');
        expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
      }
    });

    it('signs content-length into the upload-part URL', async () => {
      const url = new URL(
        await signer.presignUploadPart(`${PREFIX}k`, 'upload-id', 1, FIVE_MIB),
      );

      expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain(
        'content-length',
      );
    });

    it('signs worker URLs with the internal host and a 21600 s TTL', async () => {
      const url = new URL(await signer.presignInternalGet(`${PREFIX}k`));

      expect(url.host).toBe('minio:9000');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('21600');
    });
  });

  describe('bucket bootstrap', () => {
    const bucket = `streamtube-it-${randomUUID()}`;
    const marker = 'bootstrap-marker';
    const client = rawClient();

    afterAll(async () => {
      const cleanup = await initStorage(testConfig({ bucket }));
      await cleanup.get(StorageService).deleteObject(marker);
      await cleanup.close();
      await client.send(new DeleteBucketCommand({ Bucket: bucket }));
      client.destroy();
    });

    it('creates a missing bucket and keeps its content on a second init', async () => {
      const first = await initStorage(testConfig({ bucket }));
      await expect(
        client.send(new HeadBucketCommand({ Bucket: bucket })),
      ).resolves.toBeDefined();
      await first.get(StorageService).putObject(marker, 'x', 'text/plain');
      await first.close();

      const second = await initStorage(testConfig({ bucket }));
      await second.close();

      const head = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: marker }),
      );
      expect(head.ContentLength).toBe(1);
    });
  });
});
