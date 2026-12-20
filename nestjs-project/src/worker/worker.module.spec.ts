import { ModulesContainer } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { ScratchDirectory } from '../video-processing/scratch-directory';
import { VideoProcessingConsumer } from '../video-processing/video-processing.consumer';
import { VideoProcessingService } from '../video-processing/video-processing.service';
import { VideoProcessingQueue } from '../videos/queue/video-processing.queue';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  let module: TestingModule;

  beforeAll(async () => {
    // compile() only: no init, so the consumer's worker is never created.
    module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
  }, 30000);

  afterAll(async () => {
    await module?.close();
  });

  it('should resolve the consumer and the processing dependencies', () => {
    expect(module.get(VideoProcessingConsumer)).toBeInstanceOf(
      VideoProcessingConsumer,
    );
    expect(module.get(VideoProcessingService, { strict: false })).toBeDefined();
    expect(module.get(ScratchDirectory, { strict: false })).toBeDefined();
    expect(module.get(VideoProcessingQueue, { strict: false })).toBeDefined();
  });

  it('should not register any HTTP controller', () => {
    const modules = [...module.get(ModulesContainer).values()];

    const controllers = modules.flatMap((m) => [...m.controllers.keys()]);

    expect(controllers).toEqual([]);
  });
});
