import { getSharedConfigToken } from '@nestjs/bullmq';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { QueueOptions } from 'bullmq';
import queueConfig from '../config/queue.config';
import { QueueModule } from './queue.module';

describe('QueueModule', () => {
  it('should compile and build the shared BullMQ config from queueConfig', async () => {
    const module = await Test.createTestingModule({
      imports: [QueueModule],
    }).compile();

    const config = module.get<ConfigType<typeof queueConfig>>(queueConfig.KEY);
    const shared = module.get<QueueOptions>(getSharedConfigToken(), {
      strict: false,
    });

    expect(shared).toEqual({
      connection: { host: config.host, port: config.port },
      prefix: config.prefix,
    });
    expect(shared.connection).not.toHaveProperty('redis');
    expect(config.host).toBe('valkey');
    await module.close();
  });
});
