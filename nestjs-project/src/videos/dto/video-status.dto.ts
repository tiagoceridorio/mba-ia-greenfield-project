import { ApiProperty } from '@nestjs/swagger';
import { Video, VideoStatus } from '../entities/video.entity';

/** Response of `POST /videos/:id/upload/complete`. */
export class VideoStatusDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'dQw4w9WgXcQ' })
  slug: string;

  @ApiProperty({ enum: VideoStatus, example: VideoStatus.PROCESSANDO })
  status: VideoStatus;

  static fromEntity(video: Video): VideoStatusDto {
    return { id: video.id, slug: video.slug, status: video.status };
  }
}
