import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { mkdir, readdir, rm } from 'fs/promises';
import { join } from 'path';
import videoConfig from '../config/video.config';

/**
 * Local working directories of the worker, one per processing run:
 * `<VIDEO_SCRATCH_DIR>/<videoId>-<processingToken>` (phase-03-videos/TD-06,
 * review fix "execução sem dono"). The token is a fresh UUID per run, so two
 * runs of the same video (BullMQ is at-least-once) never share a directory.
 */
@Injectable()
export class ScratchDirectory {
  constructor(
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  /**
   * Never deletes anything: the leaf `mkdir` is not recursive, so a name
   * collision fails with `EEXIST` instead of taking over another run's files.
   */
  async create(videoId: string, processingToken: string): Promise<string> {
    const path = join(this.config.scratchDir, `${videoId}-${processingToken}`);
    await mkdir(this.config.scratchDir, { recursive: true });
    await mkdir(path);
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
