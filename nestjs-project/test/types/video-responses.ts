import type { PartUrlDto } from '../../src/videos/dto/part-url.dto';
import type { VideoStatusDto } from '../../src/videos/dto/video-status.dto';
import type { VideoUploadSessionDto } from '../../src/videos/dto/video-upload-session.dto';
import type { VideoDto } from '../../src/videos/dto/video.dto';

/** Body returned by POST /videos (201). */
export type VideoUploadSessionResponse = VideoUploadSessionDto;

/** Body returned by POST /videos/:id/part-urls (201). */
export type PartUrlResponse = PartUrlDto;

/** Body returned by POST /videos/:id/upload/complete (200). */
export type VideoStatusResponse = VideoStatusDto;

/** Body returned by GET /videos/:slug (200). */
export type VideoResponse = VideoDto;
