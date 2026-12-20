import { Test } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import videoConfig from '../config/video.config';
import { FfmpegService } from '../ffmpeg/ffmpeg.service';
import { StorageService } from '../storage/storage.service';
import { createTestDataSource } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video } from '../videos/entities/video.entity';
import { ScratchDirectory } from './scratch-directory';
import { VideoProcessingModule } from './video-processing.module';
import { VideoProcessingService } from './video-processing.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideoProcessingModule', () => {
  it('should compile and export VideoProcessingService and ScratchDirectory', async () => {
    const module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideoProcessingModule,
      ],
    }).compile();

    expect(module.get(VideoProcessingService)).toBeInstanceOf(
      VideoProcessingService,
    );
    expect(module.get(ScratchDirectory)).toBeInstanceOf(ScratchDirectory);
    expect(module.get(StorageService, { strict: false })).toBeDefined();
    expect(module.get(FfmpegService, { strict: false })).toBeDefined();
    expect(
      module.get(getRepositoryToken(Video), { strict: false }),
    ).toBeDefined();
    expect(module.get(videoConfig.KEY, { strict: false })).toBeDefined();
    await module.close();
  }, 30000);
});
