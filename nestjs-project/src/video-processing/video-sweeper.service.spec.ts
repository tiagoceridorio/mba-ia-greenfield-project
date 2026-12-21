import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { And, In, LessThan, MoreThanOrEqual } from 'typeorm';
import videoConfig from '../config/video.config';
import {
  type PendingMultipartUpload,
  StorageService,
} from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { VideoProcessingQueue } from '../videos/queue/video-processing.queue';
import { VIDEO_MISSING_JOB_GRACE_MS } from './video-processing.constants';
import { VideoSweeperService } from './video-sweeper.service';

const HOUR_MS = 60 * 60 * 1000;
const STALE_UPLOAD_HOURS = 24;
const PROCESSING_TIMEOUT_MS = 2 * HOUR_MS;
const NOW = new Date('2026-12-20T12:00:00.000Z');
const UPLOAD_CUTOFF = new Date(NOW.getTime() - STALE_UPLOAD_HOURS * HOUR_MS);
const PROCESSING_CUTOFF = new Date(NOW.getTime() - PROCESSING_TIMEOUT_MS);

function upload(uploadId: string, initiated: Date): PendingMultipartUpload {
  return { key: `videos/${uploadId}/original`, uploadId, initiated };
}

describe('VideoSweeperService', () => {
  let service: VideoSweeperService;
  const repository = {
    find: jest.fn(),
    delete: jest.fn(),
    update: jest.fn(),
  };
  const storage = {
    listMultipartUploads: jest.fn(),
    abortMultipartUpload: jest.fn(),
  };
  const queue = { requeue: jest.fn(), enqueueIfMissing: jest.fn() };

  beforeEach(async () => {
    jest.resetAllMocks();
    repository.find.mockResolvedValue([]);
    repository.delete.mockResolvedValue({ affected: 0 });
    storage.listMultipartUploads.mockResolvedValue([]);
    storage.abortMultipartUpload.mockResolvedValue(undefined);

    const module = await Test.createTestingModule({
      providers: [
        VideoSweeperService,
        { provide: getRepositoryToken(Video), useValue: repository },
        { provide: StorageService, useValue: storage },
        { provide: VideoProcessingQueue, useValue: queue },
        {
          provide: videoConfig.KEY,
          useValue: {
            staleUploadHours: STALE_UPLOAD_HOURS,
            processingTimeoutMs: PROCESSING_TIMEOUT_MS,
          },
        },
      ],
    }).compile();
    service = module.get(VideoSweeperService);
  });

  describe('abortStaleUploads', () => {
    it('should list only uploads under the videos/ prefix', async () => {
      await service.abortStaleUploads(NOW);

      expect(storage.listMultipartUploads).toHaveBeenCalledWith('videos/');
    });

    it('should abort uploads initiated before now - 24h and keep the newer ones', async () => {
      storage.listMultipartUploads.mockResolvedValue([
        upload('old', new Date(UPLOAD_CUTOFF.getTime() - 1)),
        upload('at-cutoff', UPLOAD_CUTOFF),
        upload('recent', new Date(NOW.getTime() - 23 * HOUR_MS)),
      ]);

      const result = await service.abortStaleUploads(NOW);

      expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
      expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
        'videos/old/original',
        'old',
      );
      expect(result.abortedUploads).toBe(1);
    });

    it('should look for drafts older than the cut-off or whose upload was aborted', async () => {
      storage.listMultipartUploads.mockResolvedValue([
        upload('old', new Date(UPLOAD_CUTOFF.getTime() - 1)),
      ]);

      await service.abortStaleUploads(NOW);

      expect(repository.find).toHaveBeenCalledWith({
        where: [
          { status: VideoStatus.RASCUNHO, created_at: LessThan(UPLOAD_CUTOFF) },
          { status: VideoStatus.RASCUNHO, upload_id: In(['old']) },
        ],
        select: { id: true, upload_id: true },
      });
    });

    it('should not query by upload id when nothing was aborted', async () => {
      await service.abortStaleUploads(NOW);

      expect(repository.find).toHaveBeenCalledWith({
        where: [
          { status: VideoStatus.RASCUNHO, created_at: LessThan(UPLOAD_CUTOFF) },
        ],
        select: { id: true, upload_id: true },
      });
    });

    it('should delete aborted and orphan drafts but keep a draft whose upload is still pending', async () => {
      storage.listMultipartUploads.mockResolvedValue([
        upload('aborted', new Date(UPLOAD_CUTOFF.getTime() - 1)),
        upload('pending', new Date(NOW.getTime() - HOUR_MS)),
      ]);
      repository.find.mockResolvedValue([
        { id: 'draft-aborted', upload_id: 'aborted' },
        { id: 'draft-gone', upload_id: 'not-listed' },
        { id: 'draft-pending', upload_id: 'pending' },
        { id: 'draft-no-upload', upload_id: null },
      ]);
      repository.delete.mockResolvedValue({ affected: 3 });

      const result = await service.abortStaleUploads(NOW);

      expect(repository.delete).toHaveBeenCalledWith({
        id: In(['draft-aborted', 'draft-gone', 'draft-no-upload']),
        status: VideoStatus.RASCUNHO,
      });
      expect(result).toEqual({ abortedUploads: 1, deletedDrafts: 3 });
    });

    it('should keep the draft and go on when aborting an upload fails', async () => {
      storage.listMultipartUploads.mockResolvedValue([
        upload('broken', new Date(UPLOAD_CUTOFF.getTime() - 2)),
        upload('old', new Date(UPLOAD_CUTOFF.getTime() - 1)),
      ]);
      storage.abortMultipartUpload.mockRejectedValueOnce(new Error('S3 down'));
      repository.find.mockResolvedValue([
        { id: 'draft-broken', upload_id: 'broken' },
        { id: 'draft-old', upload_id: 'old' },
      ]);
      repository.delete.mockResolvedValue({ affected: 1 });

      const result = await service.abortStaleUploads(NOW);

      expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(2);
      expect(repository.delete).toHaveBeenCalledWith({
        id: In(['draft-old']),
        status: VideoStatus.RASCUNHO,
      });
      expect(result).toEqual({ abortedUploads: 1, deletedDrafts: 1 });
    });

    it('should not delete anything when there is no stale draft', async () => {
      const result = await service.abortStaleUploads(NOW);

      expect(repository.delete).not.toHaveBeenCalled();
      expect(result).toEqual({ abortedUploads: 0, deletedDrafts: 0 });
    });
  });

  describe('requeueStuckProcessing', () => {
    it('should look for videos in processando started before now - processing timeout', async () => {
      await service.requeueStuckProcessing(NOW);

      expect(repository.find).toHaveBeenCalledWith({
        where: {
          status: VideoStatus.PROCESSANDO,
          processing_started_at: LessThan(PROCESSING_CUTOFF),
        },
        select: { id: true },
      });
    });

    it('should update processing_started_at to now when the video is re-enqueued', async () => {
      repository.find.mockResolvedValue([{ id: 'stuck' }]);
      queue.requeue.mockResolvedValue(true);

      const requeued = await service.requeueStuckProcessing(NOW);

      expect(queue.requeue).toHaveBeenCalledWith('stuck');
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'stuck', status: VideoStatus.PROCESSANDO },
        { processing_started_at: NOW },
      );
      expect(requeued).toBe(1);
    });

    it('should not update processing_started_at when requeue returns false', async () => {
      repository.find.mockResolvedValue([{ id: 'active' }]);
      queue.requeue.mockResolvedValue(false);

      const requeued = await service.requeueStuckProcessing(NOW);

      expect(repository.update).not.toHaveBeenCalled();
      expect(requeued).toBe(0);
    });

    it('should go on with the other videos when one requeue fails', async () => {
      repository.find.mockResolvedValue([{ id: 'broken' }, { id: 'stuck' }]);
      queue.requeue
        .mockRejectedValueOnce(new Error('Valkey down'))
        .mockResolvedValueOnce(true);

      const requeued = await service.requeueStuckProcessing(NOW);

      expect(repository.update).toHaveBeenCalledTimes(1);
      expect(repository.update).toHaveBeenCalledWith(
        { id: 'stuck', status: VideoStatus.PROCESSANDO },
        { processing_started_at: NOW },
      );
      expect(requeued).toBe(1);
    });
  });

  describe('requeueStuckProcessing — videos without a job', () => {
    const GRACE_CUTOFF = new Date(NOW.getTime() - VIDEO_MISSING_JOB_GRACE_MS);

    it('should look, after the grace, only before the timeout cut-off', async () => {
      await service.requeueStuckProcessing(NOW);

      expect(repository.find).toHaveBeenNthCalledWith(2, {
        where: {
          status: VideoStatus.PROCESSANDO,
          processing_started_at: And(
            MoreThanOrEqual(PROCESSING_CUTOFF),
            LessThan(GRACE_CUTOFF),
          ),
        },
        select: { id: true },
      });
    });

    it('should enqueue a video with no job and leave processing_started_at alone', async () => {
      repository.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'lost' }]);
      queue.enqueueIfMissing.mockResolvedValue(true);

      const requeued = await service.requeueStuckProcessing(NOW);

      expect(queue.enqueueIfMissing).toHaveBeenCalledWith('lost');
      expect(queue.requeue).not.toHaveBeenCalled();
      expect(repository.update).not.toHaveBeenCalled();
      expect(requeued).toBe(1);
    });

    it('should not count a video whose job already exists', async () => {
      repository.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'queued' }]);
      queue.enqueueIfMissing.mockResolvedValue(false);

      await expect(service.requeueStuckProcessing(NOW)).resolves.toBe(0);
    });

    it('should count both paths and go on when one enqueue fails', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      repository.find
        .mockResolvedValueOnce([{ id: 'stuck' }])
        .mockResolvedValueOnce([{ id: 'broken' }, { id: 'lost' }]);
      queue.requeue.mockResolvedValue(true);
      queue.enqueueIfMissing
        .mockRejectedValueOnce(new Error('Valkey down'))
        .mockResolvedValueOnce(true);

      const requeued = await service.requeueStuckProcessing(NOW);

      expect(queue.enqueueIfMissing).toHaveBeenCalledTimes(2);
      expect(requeued).toBe(2);
    });

    it('should skip the query when the timeout is shorter than the grace', async () => {
      const module = await Test.createTestingModule({
        providers: [
          VideoSweeperService,
          { provide: getRepositoryToken(Video), useValue: repository },
          { provide: StorageService, useValue: storage },
          { provide: VideoProcessingQueue, useValue: queue },
          {
            provide: videoConfig.KEY,
            useValue: {
              staleUploadHours: STALE_UPLOAD_HOURS,
              processingTimeoutMs: VIDEO_MISSING_JOB_GRACE_MS,
            },
          },
        ],
      }).compile();

      await module.get(VideoSweeperService).requeueStuckProcessing(NOW);

      expect(repository.find).toHaveBeenCalledTimes(1);
    });
  });

  describe('sweep', () => {
    it('should run both sweeps with the same now and return the counts', async () => {
      storage.listMultipartUploads.mockResolvedValue([
        upload('old', new Date(UPLOAD_CUTOFF.getTime() - 1)),
      ]);
      repository.find
        .mockResolvedValueOnce([{ id: 'draft-old', upload_id: 'old' }])
        .mockResolvedValueOnce([{ id: 'stuck' }]);
      repository.delete.mockResolvedValue({ affected: 1 });
      queue.requeue.mockResolvedValue(true);

      const result = await service.sweep(NOW);

      expect(result).toEqual({
        abortedUploads: 1,
        deletedDrafts: 1,
        requeuedVideos: 1,
      });
    });
  });
});
