import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Video } from './entities/video.entity';
import { VideoQueueModule } from './queue/video-queue.module';

@Module({
  imports: [TypeOrmModule.forFeature([Video]), VideoQueueModule],
})
export class VideosModule {}
