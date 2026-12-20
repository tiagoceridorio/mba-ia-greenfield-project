import type { ConfigType } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import videoConfig from '../config/video.config';
import { ScratchDirectory } from './scratch-directory';

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe('ScratchDirectory (integration — filesystem)', () => {
  let module: TestingModule;
  let scratch: ScratchDirectory;
  let root: string;

  async function compileWithRoot(scratchDir: string): Promise<void> {
    await module?.close();
    module = await Test.createTestingModule({
      providers: [
        ScratchDirectory,
        {
          provide: videoConfig.KEY,
          useValue: { scratchDir } as ConfigType<typeof videoConfig>,
        },
      ],
    }).compile();
    scratch = module.get(ScratchDirectory);
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'scratch-it-'));
    await compileWithRoot(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await module?.close();
  });

  describe('create', () => {
    it('should create an empty <root>/<videoId>-<processingToken>', async () => {
      const videoId = randomUUID();
      const token = randomUUID();

      const path = await scratch.create(videoId, token);

      expect(path).toBe(join(root, `${videoId}-${token}`));
      expect(await readdir(path)).toEqual([]);
    });

    it('should create the root when it does not exist yet', async () => {
      const nestedRoot = join(root, 'not', 'there');
      await compileWithRoot(nestedRoot);

      const path = await scratch.create(randomUUID(), randomUUID());

      expect(await exists(path)).toBe(true);
    });

    it('should keep two runs of the same video apart, without touching the other run', async () => {
      const videoId = randomUUID();
      const first = await scratch.create(videoId, randomUUID());
      await writeFile(join(first, 'playback.mp4'), 'in progress');

      const second = await scratch.create(videoId, randomUUID());

      expect(second).not.toBe(first);
      expect(await readdir(first)).toEqual(['playback.mp4']);
      expect(await readdir(second)).toEqual([]);
    });

    it('should fail with EEXIST instead of reusing a directory with the same token', async () => {
      const videoId = randomUUID();
      const token = randomUUID();
      const existing = await scratch.create(videoId, token);
      await writeFile(join(existing, 'playback.mp4'), 'in progress');

      await expect(scratch.create(videoId, token)).rejects.toMatchObject({
        code: 'EEXIST',
      });
      expect(await readdir(existing)).toEqual(['playback.mp4']);
    });
  });

  describe('remove', () => {
    it('should delete the directory with its contents', async () => {
      const path = await scratch.create(randomUUID(), randomUUID());
      await mkdir(join(path, 'nested'));
      await writeFile(join(path, 'nested', 'thumbnail.jpg'), 'jpeg');

      await scratch.remove(path);

      expect(await exists(path)).toBe(false);
    });

    it('should not fail when the directory is already gone', async () => {
      await expect(
        scratch.remove(join(root, 'missing')),
      ).resolves.toBeUndefined();
    });
  });

  describe('removeAll', () => {
    it('should empty the root and keep the root itself', async () => {
      const a = await scratch.create(randomUUID(), randomUUID());
      await scratch.create(randomUUID(), randomUUID());
      await writeFile(join(a, 'playback.mp4'), 'partial');
      await writeFile(join(root, 'stray-file'), 'x');

      await scratch.removeAll();

      expect(await exists(root)).toBe(true);
      expect(await readdir(root)).toEqual([]);
    });

    it('should not fail when the root does not exist', async () => {
      await compileWithRoot(join(root, 'missing-root'));

      await expect(scratch.removeAll()).resolves.toBeUndefined();
    });
  });
});
