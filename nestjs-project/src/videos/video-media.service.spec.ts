import { Test } from '@nestjs/testing';
import { StorageService } from '../storage/storage.service';
import { attachmentDisposition } from './content-disposition.util';
import { Video, VideoStatus } from './entities/video.entity';
import { VideoMediaService } from './video-media.service';
import {
  originalObjectKey,
  playbackObjectKey,
  thumbnailObjectKey,
} from './videos.constants';
import {
  VideoNotFoundException,
  VideoNotReadyException,
} from './videos.exceptions';
import { VideosService } from './videos.service';

const USER_ID = '6f1c2a4e-5b7d-4c1a-9e2f-0a1b2c3d4e5f';
const VIDEO_ID = '0b7e8f9a-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
const SLUG = 'Ab3_dE-9xYz';
const PRESIGNED_URL = 'http://localhost:9000/streamtube-videos/signed';

function buildVideo(overrides: Partial<Video> = {}): Video {
  return Object.assign(new Video(), {
    id: VIDEO_ID,
    slug: SLUG,
    status: VideoStatus.PRONTO,
    original_filename: 'aula.mp4',
    original_key: originalObjectKey(VIDEO_ID),
    playback_key: playbackObjectKey(VIDEO_ID),
    thumbnail_key: thumbnailObjectKey(VIDEO_ID),
    mime_type: 'video/mp4',
    playback_compatible: true,
    ...overrides,
  });
}

describe('VideoMediaService', () => {
  let service: VideoMediaService;
  let findBySlugForOwner: jest.Mock<Promise<Video>, [string, string]>;
  let presignPublicGet: jest.Mock<
    Promise<string>,
    Parameters<StorageService['presignPublicGet']>
  >;

  beforeEach(async () => {
    findBySlugForOwner = jest.fn<Promise<Video>, [string, string]>();
    presignPublicGet = jest
      .fn<Promise<string>, Parameters<StorageService['presignPublicGet']>>()
      .mockResolvedValue(PRESIGNED_URL);

    const module = await Test.createTestingModule({
      providers: [
        VideoMediaService,
        { provide: VideosService, useValue: { findBySlugForOwner } },
        { provide: StorageService, useValue: { presignPublicGet } },
      ],
    }).compile();

    service = module.get(VideoMediaService);
  });

  describe('getStreamUrl', () => {
    it('should sign the playback rendition when it exists', async () => {
      findBySlugForOwner.mockResolvedValue(buildVideo());

      const url = await service.getStreamUrl(USER_ID, SLUG);

      expect(url).toBe(PRESIGNED_URL);
      expect(findBySlugForOwner).toHaveBeenCalledWith(USER_ID, SLUG);
      expect(presignPublicGet).toHaveBeenCalledWith(
        playbackObjectKey(VIDEO_ID),
        { responseContentType: 'video/mp4' },
      );
    });

    it('should sign the original when there is no playback rendition', async () => {
      findBySlugForOwner.mockResolvedValue(
        buildVideo({
          playback_key: null,
          playback_compatible: false,
          mime_type: 'video/webm',
        }),
      );

      await service.getStreamUrl(USER_ID, SLUG);

      expect(presignPublicGet).toHaveBeenCalledWith(
        originalObjectKey(VIDEO_ID),
        { responseContentType: 'video/webm' },
      );
    });

    it('should not override the content type when the mime type is unknown', async () => {
      findBySlugForOwner.mockResolvedValue(
        buildVideo({ playback_key: null, mime_type: null }),
      );

      await service.getStreamUrl(USER_ID, SLUG);

      expect(presignPublicGet).toHaveBeenCalledWith(
        originalObjectKey(VIDEO_ID),
        { responseContentType: undefined },
      );
    });
  });

  describe('getDownloadUrl', () => {
    it('should sign the original with an attachment disposition', async () => {
      findBySlugForOwner.mockResolvedValue(
        buildVideo({ original_filename: 'Aula de introdução.mp4' }),
      );

      const url = await service.getDownloadUrl(USER_ID, SLUG);

      expect(url).toBe(PRESIGNED_URL);
      expect(presignPublicGet).toHaveBeenCalledWith(
        originalObjectKey(VIDEO_ID),
        {
          responseContentDisposition: attachmentDisposition(
            'Aula de introdução.mp4',
          ),
        },
      );
    });
  });

  describe('getThumbnailUrl', () => {
    it('should sign the thumbnail as image/jpeg', async () => {
      findBySlugForOwner.mockResolvedValue(buildVideo());

      const url = await service.getThumbnailUrl(USER_ID, SLUG);

      expect(url).toBe(PRESIGNED_URL);
      expect(presignPublicGet).toHaveBeenCalledWith(
        thumbnailObjectKey(VIDEO_ID),
        { responseContentType: 'image/jpeg' },
      );
    });

    it('should throw VideoNotFoundException when the video has no thumbnail', async () => {
      findBySlugForOwner.mockResolvedValue(buildVideo({ thumbnail_key: null }));

      await expect(service.getThumbnailUrl(USER_ID, SLUG)).rejects.toThrow(
        VideoNotFoundException,
      );
      expect(presignPublicGet).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ['getStreamUrl', (s: VideoMediaService) => s.getStreamUrl(USER_ID, SLUG)],
    [
      'getDownloadUrl',
      (s: VideoMediaService) => s.getDownloadUrl(USER_ID, SLUG),
    ],
    [
      'getThumbnailUrl',
      (s: VideoMediaService) => s.getThumbnailUrl(USER_ID, SLUG),
    ],
  ])('%s', (_name, call) => {
    it.each([VideoStatus.RASCUNHO, VideoStatus.PROCESSANDO, VideoStatus.ERRO])(
      'should throw VideoNotReadyException when the status is %s',
      async (status) => {
        findBySlugForOwner.mockResolvedValue(buildVideo({ status }));

        await expect(call(service)).rejects.toThrow(VideoNotReadyException);
        expect(presignPublicGet).not.toHaveBeenCalled();
      },
    );

    it('should propagate VideoNotFoundException for a non-owner', async () => {
      findBySlugForOwner.mockRejectedValue(new VideoNotFoundException());

      await expect(call(service)).rejects.toThrow(VideoNotFoundException);
      expect(presignPublicGet).not.toHaveBeenCalled();
    });
  });
});
