import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import videoConfig from '../config/video.config';
import { FfmpegModule } from '../ffmpeg/ffmpeg.module';
import { StorageModule } from '../storage/storage.module';
import { Video } from '../videos/entities/video.entity';
import { ScratchDirectory } from './scratch-directory';
import { VideoProcessingService } from './video-processing.service';

/** Imported only by the `WorkerModule` (phase-03-videos/TD-05). */
@Module({
  imports: [
    ConfigModule.forFeature(videoConfig),
    TypeOrmModule.forFeature([Video]),
    StorageModule,
    FfmpegModule,
  ],
  providers: [VideoProcessingService, ScratchDirectory],
  exports: [VideoProcessingService, ScratchDirectory],
})
export class VideoProcessingModule {}
