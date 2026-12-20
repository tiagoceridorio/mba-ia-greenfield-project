import { ApiProperty } from '@nestjs/swagger';
import { VideoStatus } from '../entities/video.entity';

/** Response of `POST /videos`: the draft and how to split its upload. */
export class VideoUploadSessionDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'dQw4w9WgXcQ', minLength: 11, maxLength: 11 })
  slug: string;

  @ApiProperty({ enum: [VideoStatus.RASCUNHO], example: VideoStatus.RASCUNHO })
  status: VideoStatus;

  @ApiProperty({ type: 'integer', example: 67108864 })
  part_size: number;

  @ApiProperty({ type: 'integer', example: 160 })
  part_count: number;
}
