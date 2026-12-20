import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import videoConfig from '../config/video.config';
import { FfmpegModule } from '../ffmpeg/ffmpeg.module';
import { StorageModule } from '../storage/storage.module';
import { Video } from '../videos/entities/video.entity';
import { VideoQueueModule } from '../videos/queue/video-queue.module';
import { ScratchDirectory } from './scratch-directory';
import { VideoProcessingService } from './video-processing.service';
import { VideoSweeperScheduler } from './video-sweeper.scheduler';
import { VideoSweeperService } from './video-sweeper.service';

/** Imported only by the `WorkerModule` (phase-03-videos/TD-05). */
@Module({
  imports: [
    ConfigModule.forFeature(videoConfig),
    TypeOrmModule.forFeature([Video]),
    StorageModule,
    FfmpegModule,
    VideoQueueModule,
  ],
  providers: [
    VideoProcessingService,
    ScratchDirectory,
    VideoSweeperService,
    VideoSweeperScheduler,
  ],
  exports: [VideoProcessingService, ScratchDirectory, VideoSweeperService],
})
export class VideoProcessingModule {}
