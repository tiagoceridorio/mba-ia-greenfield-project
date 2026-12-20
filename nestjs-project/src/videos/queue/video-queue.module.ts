import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import videoConfig from '../../config/video.config';
import { VideoProcessingQueue } from './video-processing.queue';
import {
  VIDEO_MAINTENANCE_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from './video-queue.constants';

@Module({
  imports: [
    ConfigModule.forFeature(videoConfig),
    BullModule.registerQueue(
      { name: VIDEO_PROCESSING_QUEUE },
      { name: VIDEO_MAINTENANCE_QUEUE },
    ),
  ],
  providers: [VideoProcessingQueue],
  exports: [VideoProcessingQueue, BullModule],
})
export class VideoQueueModule {}
