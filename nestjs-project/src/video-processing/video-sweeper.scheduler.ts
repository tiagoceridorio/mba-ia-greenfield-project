import { InjectQueue } from '@nestjs/bullmq';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Queue } from 'bullmq';
import videoConfig from '../config/video.config';
import {
  SWEEP_VIDEOS_JOB,
  VIDEO_MAINTENANCE_FAILED_JOBS_KEPT,
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_SWEEPER_SCHEDULER_ID,
} from '../videos/queue/video-queue.constants';

/**
 * Registers the `video-sweeper` job scheduler on every boot. `upsertJobScheduler`
 * is idempotent: booting again (or a second worker) keeps a single scheduler
 * and only updates its interval (phase-03-videos/TD-03, TD-04).
 */
@Injectable()
export class VideoSweeperScheduler implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(VIDEO_MAINTENANCE_QUEUE)
    private readonly maintenanceQueue: Queue,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.maintenanceQueue.upsertJobScheduler(
      VIDEO_SWEEPER_SCHEDULER_ID,
      { every: this.config.sweepIntervalMs },
      {
        name: SWEEP_VIDEOS_JOB,
        data: {},
        opts: {
          removeOnComplete: true,
          removeOnFail: VIDEO_MAINTENANCE_FAILED_JOBS_KEPT,
        },
      },
    );
  }
}
