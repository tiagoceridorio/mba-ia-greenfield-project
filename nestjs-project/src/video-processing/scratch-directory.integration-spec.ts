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
    it('should create <root>/<videoId>-<attemptsMade>', async () => {
      const videoId = randomUUID();

      const path = await scratch.create(videoId, 2);

      expect(path).toBe(join(root, `${videoId}-2`));
      expect(await readdir(path)).toEqual([]);
    });

    it('should create the root when it does not exist yet', async () => {
      const nestedRoot = join(root, 'not', 'there');
      await compileWithRoot(nestedRoot);

      const path = await scratch.create(randomUUID(), 0);

      expect(await exists(path)).toBe(true);
    });

    it('should start empty even if a previous run of the same attempt left files', async () => {
      const videoId = randomUUID();
      const stale = await scratch.create(videoId, 1);
      await writeFile(join(stale, 'playback.mp4'), 'partial');

      const path = await scratch.create(videoId, 1);

      expect(path).toBe(stale);
      expect(await readdir(path)).toEqual([]);
    });

    it('should keep attempts of the same video apart', async () => {
      const videoId = randomUUID();

      const first = await scratch.create(videoId, 1);
      const second = await scratch.create(videoId, 2);

      expect(first).not.toBe(second);
      expect(await exists(first)).toBe(true);
      expect(await exists(second)).toBe(true);
    });
  });

  describe('remove', () => {
    it('should delete the directory with its contents', async () => {
      const path = await scratch.create(randomUUID(), 1);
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
      const a = await scratch.create(randomUUID(), 1);
      await scratch.create(randomUUID(), 3);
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
