import { ApiProperty } from '@nestjs/swagger';
import { Video, VideoStatus } from '../entities/video.entity';

/** Response of `GET /videos/:slug`: state and metadata of the video. */
export class VideoDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'dQw4w9WgXcQ' })
  slug: string;

  @ApiProperty({ enum: VideoStatus })
  status: VideoStatus;

  @ApiProperty({ example: 'aula.mp4' })
  original_filename: string;

  @ApiProperty({ type: 'integer', nullable: true })
  size_bytes: number | null;

  @ApiProperty({ type: 'number', nullable: true })
  duration_seconds: number | null;

  @ApiProperty({ type: 'integer', nullable: true })
  width: number | null;

  @ApiProperty({ type: 'integer', nullable: true })
  height: number | null;

  @ApiProperty({ type: 'string', nullable: true, example: 'h264' })
  video_codec: string | null;

  @ApiProperty({ type: 'string', nullable: true, example: 'aac' })
  audio_codec: string | null;

  @ApiProperty({ type: 'string', nullable: true, example: 'mov,mp4,m4a' })
  container_format: string | null;

  @ApiProperty({ type: 'integer', nullable: true, description: 'bits/s' })
  bitrate: number | null;

  @ApiProperty({ type: 'string', nullable: true, example: 'video/mp4' })
  mime_type: string | null;

  @ApiProperty({ type: 'boolean', nullable: true })
  playback_compatible: boolean | null;

  @ApiProperty({ type: 'string', nullable: true, example: 'PROBE_FAILED' })
  failure_reason: string | null;

  @ApiProperty({ format: 'date-time' })
  created_at: string;

  @ApiProperty({ format: 'date-time' })
  updated_at: string;

  static fromEntity(video: Video): VideoDto {
    return {
      id: video.id,
      slug: video.slug,
      status: video.status,
      original_filename: video.original_filename,
      size_bytes: video.size_bytes,
      duration_seconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      video_codec: video.video_codec,
      audio_codec: video.audio_codec,
      container_format: video.container_format,
      bitrate: video.bitrate,
      mime_type: video.mime_type,
      playback_compatible: video.playback_compatible,
      failure_reason: video.failure_reason,
      created_at: video.created_at.toISOString(),
      updated_at: video.updated_at.toISOString(),
    };
  }
}
