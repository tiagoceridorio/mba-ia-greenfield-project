import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module';

/** Entrypoint of the video worker: application context only, no HTTP server. */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
}

void bootstrap();
