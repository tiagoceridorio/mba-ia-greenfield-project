import { Injectable } from '@nestjs/common';
import { StorageService } from '../storage/storage.service';
import { THUMBNAIL_MIME_TYPE } from '../video-processing/video-processing.constants';
import { attachmentDisposition } from './content-disposition.util';
import { type Video, VideoStatus } from './entities/video.entity';
import {
  VideoNotFoundException,
  VideoNotReadyException,
} from './videos.exceptions';
import { VideosService } from './videos.service';

/**
 * Hands out short-lived presigned URLs of the public storage endpoint for the
 * media of a ready video. The file itself never goes through the API: the
 * storage serves it (including `Range` requests) straight to the client.
 */
@Injectable()
export class VideoMediaService {
  constructor(
    private readonly videosService: VideosService,
    private readonly storageService: StorageService,
  ) {}

  /** Faststart rendition when it exists, otherwise the original. */
  async getStreamUrl(userId: string, slug: string): Promise<string> {
    const video = await this.findReadyVideo(userId, slug);
    return this.storageService.presignPublicGet(
      video.playback_key ?? video.original_key,
      { responseContentType: video.mime_type ?? undefined },
    );
  }

  async getDownloadUrl(userId: string, slug: string): Promise<string> {
    const video = await this.findReadyVideo(userId, slug);
    return this.storageService.presignPublicGet(video.original_key, {
      responseContentDisposition: attachmentDisposition(
        video.original_filename,
      ),
    });
  }

  async getThumbnailUrl(userId: string, slug: string): Promise<string> {
    const video = await this.findReadyVideo(userId, slug);
    if (!video.thumbnail_key) {
      throw new VideoNotFoundException();
    }
    return this.storageService.presignPublicGet(video.thumbnail_key, {
      responseContentType: THUMBNAIL_MIME_TYPE,
    });
  }

  private async findReadyVideo(userId: string, slug: string): Promise<Video> {
    const video = await this.videosService.findBySlugForOwner(userId, slug);
    if (video.status !== VideoStatus.PRONTO) {
      throw new VideoNotReadyException();
    }
    return video;
  }
}
