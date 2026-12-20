import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { mkdir, readdir, rm } from 'fs/promises';
import { join } from 'path';
import videoConfig from '../config/video.config';

/**
 * Local working directories of the worker, one per job attempt:
 * `<VIDEO_SCRATCH_DIR>/<videoId>-<attemptsMade>` (phase-03-videos/TD-06).
 */
@Injectable()
export class ScratchDirectory {
  constructor(
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  /** Starts empty even if a crashed attempt with the same number left files. */
  async create(videoId: string, attemptsMade: number): Promise<string> {
    const path = join(this.config.scratchDir, `${videoId}-${attemptsMade}`);
    await rm(path, { recursive: true, force: true });
    await mkdir(path, { recursive: true });
    return path;
  }

  async remove(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
  }

  /**
   * Boot cleanup: empties the scratch root but keeps the root itself, which
   * may be a mounted volume.
   */
  async removeAll(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.config.scratchDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      await this.remove(join(this.config.scratchDir, entry));
    }
  }
}
