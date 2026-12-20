import { Module, type OnApplicationBootstrap } from '@nestjs/common';
import { RootConfigModule } from '../config/root-config.module';
import { DatabaseModule } from '../database/database.module';
import { QueueModule } from '../queue/queue.module';
import { UsersModule } from '../users/users.module';
import { ScratchDirectory } from '../video-processing/scratch-directory';
import { VideoMaintenanceConsumer } from '../video-processing/video-maintenance.consumer';
import { VideoProcessingConsumer } from '../video-processing/video-processing.consumer';
import { VideoProcessingModule } from '../video-processing/video-processing.module';
import { VideoQueueModule } from '../videos/queue/video-queue.module';

/**
 * Root module of the worker process (`src/worker.ts`): no HTTP, and the only
 * place where queue consumers are registered (phase-03-videos/TD-05).
 */
@Module({
  imports: [
    RootConfigModule,
    DatabaseModule,
    QueueModule,
    VideoQueueModule,
    VideoProcessingModule,
    // `autoLoadEntities` only sees entities registered by imported modules:
    // `Video#channel` needs `Channel`, which in turn needs `User`.
    UsersModule,
  ],
  providers: [VideoProcessingConsumer, VideoMaintenanceConsumer],
})
export class WorkerModule implements OnApplicationBootstrap {
  constructor(
    private readonly scratchDirectory: ScratchDirectory,
    private readonly videoProcessingConsumer: VideoProcessingConsumer,
  ) {}

  /** Leftovers of a previous run are removed before any job is pulled. */
  async onApplicationBootstrap(): Promise<void> {
    await this.scratchDirectory.removeAll();
    this.videoProcessingConsumer.start();
  }
}
