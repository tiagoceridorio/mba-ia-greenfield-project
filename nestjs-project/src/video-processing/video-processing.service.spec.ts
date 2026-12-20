import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { readFile } from 'fs/promises';
import { FfmpegService } from '../ffmpeg/ffmpeg.service';
import { ProbeParseError, type ProbeResult } from '../ffmpeg/ffprobe-parser';
import {
  ProcessAbortedError,
  ProcessFailedError,
} from '../ffmpeg/process-runner';
import { StorageService } from '../storage/storage.service';
import {
  MAX_VIDEO_SIZE_BYTES,
  Video,
  VideoStatus,
} from '../videos/entities/video.entity';
import { ScratchDirectory } from './scratch-directory';
import { VideoProcessingFailure } from './video-processing.failure';
import { VideoProcessingService } from './video-processing.service';

jest.mock('fs/promises', () => ({
  ...jest.requireActual<typeof import('fs/promises')>('fs/promises'),
  readFile: jest.fn(),
}));

const VIDEO_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ATTEMPTS_MADE = 1;
const SCRATCH = `/scratch/${VIDEO_ID}-${ATTEMPTS_MADE}`;
const ORIGINAL_KEY = `videos/${VIDEO_ID}/original`;
const INPUT_URL = 'http://minio:9000/bucket/original?X-Amz-Signature=abc';
const THUMBNAIL_BYTES = Buffer.from('jpeg');

const H264_PROBE: ProbeResult = {
  duration_seconds: 12.5,
  width: 1920,
  height: 1080,
  video_codec: 'h264',
  audio_codec: 'aac',
  container_format: 'mov,mp4,m4a,3gp,3g2,mj2',
  bitrate: 4000000,
};

function buildVideo(status: VideoStatus): Video {
  return { id: VIDEO_ID, status, original_key: ORIGINAL_KEY } as Video;
}

describe('VideoProcessingService', () => {
  let service: VideoProcessingService;
  const repository = { findOneBy: jest.fn(), update: jest.fn() };
  const storage = {
    headObject: jest.fn(),
    presignInternalGet: jest.fn(),
    uploadFile: jest.fn(),
    putObject: jest.fn(),
  };
  const ffmpeg = {
    probe: jest.fn(),
    remuxFaststart: jest.fn(),
    extractThumbnail: jest.fn(),
  };
  const scratchDirectory = { create: jest.fn(), remove: jest.fn() };
  const signal = new AbortController().signal;

  beforeEach(async () => {
    jest.resetAllMocks();
    repository.findOneBy.mockResolvedValue(buildVideo(VideoStatus.PROCESSANDO));
    repository.update.mockResolvedValue({ affected: 1 });
    storage.headObject.mockResolvedValue({
      contentLength: 5_000_000,
      contentType: 'video/mp4',
    });
    storage.presignInternalGet.mockResolvedValue(INPUT_URL);
    ffmpeg.probe.mockResolvedValue(H264_PROBE);
    scratchDirectory.create.mockResolvedValue(SCRATCH);
    jest.mocked(readFile).mockResolvedValue(THUMBNAIL_BYTES);

    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingService,
        { provide: getRepositoryToken(Video), useValue: repository },
        { provide: StorageService, useValue: storage },
        { provide: FfmpegService, useValue: ffmpeg },
        { provide: ScratchDirectory, useValue: scratchDirectory },
      ],
    }).compile();
    service = module.get(VideoProcessingService);
  });

  describe('when the video is not in processando', () => {
    it.each([VideoStatus.RASCUNHO, VideoStatus.PRONTO, VideoStatus.ERRO])(
      'should do nothing for status %s',
      async (status) => {
        repository.findOneBy.mockResolvedValue(buildVideo(status));

        await service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

        expect(scratchDirectory.create).not.toHaveBeenCalled();
        expect(storage.headObject).not.toHaveBeenCalled();
        expect(ffmpeg.probe).not.toHaveBeenCalled();
        expect(repository.update).not.toHaveBeenCalled();
      },
    );

    it('should do nothing when the video no longer exists', async () => {
      repository.findOneBy.mockResolvedValue(null);

      await service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

      expect(scratchDirectory.create).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
    });
  });

  describe('with a browser-compatible video', () => {
    it('should remux, upload the playback rendition and the thumbnail, and mark it pronto', async () => {
      await service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

      expect(scratchDirectory.create).toHaveBeenCalledWith(
        VIDEO_ID,
        ATTEMPTS_MADE,
      );
      expect(storage.presignInternalGet).toHaveBeenCalledWith(ORIGINAL_KEY);
      expect(ffmpeg.remuxFaststart).toHaveBeenCalledWith(
        INPUT_URL,
        `${SCRATCH}/playback.mp4`,
        signal,
      );
      expect(storage.uploadFile).toHaveBeenCalledWith(
        `videos/${VIDEO_ID}/playback.mp4`,
        `${SCRATCH}/playback.mp4`,
        'video/mp4',
        signal,
      );
      expect(ffmpeg.extractThumbnail).toHaveBeenCalledWith(
        INPUT_URL,
        1,
        `${SCRATCH}/thumbnail.jpg`,
        signal,
      );
      expect(storage.putObject).toHaveBeenCalledWith(
        `videos/${VIDEO_ID}/thumbnail.jpg`,
        THUMBNAIL_BYTES,
        'image/jpeg',
      );
      expect(repository.update).toHaveBeenCalledWith(
        { id: VIDEO_ID, status: VideoStatus.PROCESSANDO },
        {
          status: VideoStatus.PRONTO,
          duration_seconds: 12.5,
          width: 1920,
          height: 1080,
          video_codec: 'h264',
          audio_codec: 'aac',
          container_format: 'mov,mp4,m4a,3gp,3g2,mj2',
          bitrate: 4000000,
          size_bytes: 5_000_000,
          thumbnail_key: `videos/${VIDEO_ID}/thumbnail.jpg`,
          failure_reason: null,
          playback_key: `videos/${VIDEO_ID}/playback.mp4`,
          playback_compatible: true,
          mime_type: 'video/mp4',
        },
      );
      expect(scratchDirectory.remove).toHaveBeenCalledWith(SCRATCH);
    });

    it('should take the thumbnail at the first frame when the duration is unknown', async () => {
      ffmpeg.probe.mockResolvedValue({ ...H264_PROBE, duration_seconds: null });

      await service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

      expect(ffmpeg.extractThumbnail).toHaveBeenCalledWith(
        INPUT_URL,
        0,
        `${SCRATCH}/thumbnail.jpg`,
        signal,
      );
      expect(repository.update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          status: VideoStatus.PRONTO,
          duration_seconds: null,
        }),
      );
    });
  });

  describe('with a codec browsers cannot play', () => {
    it('should keep the original, mark it pronto with playback_compatible false', async () => {
      ffmpeg.probe.mockResolvedValue({
        ...H264_PROBE,
        video_codec: 'vp9',
        audio_codec: 'opus',
        container_format: 'matroska,webm',
      });
      storage.headObject.mockResolvedValue({
        contentLength: 3_000_000,
        contentType: 'video/webm',
      });

      await service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

      expect(ffmpeg.remuxFaststart).not.toHaveBeenCalled();
      expect(storage.uploadFile).not.toHaveBeenCalled();
      expect(storage.putObject).toHaveBeenCalledWith(
        `videos/${VIDEO_ID}/thumbnail.jpg`,
        THUMBNAIL_BYTES,
        'image/jpeg',
      );
      expect(repository.update).toHaveBeenCalledWith(
        { id: VIDEO_ID, status: VideoStatus.PROCESSANDO },
        expect.objectContaining({
          status: VideoStatus.PRONTO,
          playback_key: null,
          playback_compatible: false,
          mime_type: 'video/webm',
          size_bytes: 3_000_000,
        }),
      );
    });

    it('should store a null mime_type when the original has no Content-Type', async () => {
      ffmpeg.probe.mockResolvedValue({ ...H264_PROBE, video_codec: 'hevc' });
      storage.headObject.mockResolvedValue({
        contentLength: 3_000_000,
        contentType: undefined,
      });

      await service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

      expect(repository.update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ mime_type: null }),
      );
    });
  });

  describe('failures', () => {
    it('should reject with SIZE_EXCEEDED above 10GB without probing', async () => {
      storage.headObject.mockResolvedValue({
        contentLength: MAX_VIDEO_SIZE_BYTES + 1,
        contentType: 'video/mp4',
      });

      const result = service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

      await expect(result).rejects.toBeInstanceOf(VideoProcessingFailure);
      await expect(result).rejects.toMatchObject({
        reason: 'SIZE_EXCEEDED',
        recoverable: false,
      });
      expect(ffmpeg.probe).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(scratchDirectory.remove).toHaveBeenCalledWith(SCRATCH);
    });

    it('should accept exactly 10GB', async () => {
      storage.headObject.mockResolvedValue({
        contentLength: MAX_VIDEO_SIZE_BYTES,
        contentType: 'video/mp4',
      });

      await service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

      expect(repository.update).toHaveBeenCalled();
    });

    it.each([
      [
        'ffprobe exits with an error',
        new ProcessFailedError('ffprobe', 1, null, 'Invalid data'),
      ],
      [
        'ffprobe output has no video stream',
        new ProbeParseError('no video stream found'),
      ],
    ])('should reject with PROBE_FAILED when %s', async (_label, error) => {
      ffmpeg.probe.mockRejectedValue(error);

      const result = service.process(VIDEO_ID, ATTEMPTS_MADE, signal);

      await expect(result).rejects.toMatchObject({
        name: 'VideoProcessingFailure',
        reason: 'PROBE_FAILED',
        recoverable: false,
        cause: error,
      });
      expect(ffmpeg.extractThumbnail).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(scratchDirectory.remove).toHaveBeenCalledWith(SCRATCH);
    });

    it('should propagate an abort as is, not as PROBE_FAILED', async () => {
      const aborted = new ProcessAbortedError('ffprobe');
      ffmpeg.probe.mockRejectedValue(aborted);

      await expect(
        service.process(VIDEO_ID, ATTEMPTS_MADE, signal),
      ).rejects.toBe(aborted);
      expect(scratchDirectory.remove).toHaveBeenCalledWith(SCRATCH);
    });

    it('should propagate transient errors after the probe and still remove the scratch directory', async () => {
      const uploadError = new Error('connection reset');
      storage.uploadFile.mockRejectedValue(uploadError);

      await expect(
        service.process(VIDEO_ID, ATTEMPTS_MADE, signal),
      ).rejects.toBe(uploadError);
      expect(repository.update).not.toHaveBeenCalled();
      expect(scratchDirectory.remove).toHaveBeenCalledWith(SCRATCH);
    });
  });
});
