import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../../src/app.module';
import { AuthService } from '../../src/auth/auth.service';
import { DomainExceptionFilter } from '../../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../../src/common/filters/validation-exception.filter';
import type { LoginResponse } from '../types/auth-responses';

/** One request received by the API, as seen by the HTTP server. */
export interface ReceivedRequest {
  method: string;
  path: string;
  /** Bytes of the request body (`Content-Length`, or counted when chunked). */
  bodyBytes: number;
}

export interface E2eApp {
  app: INestApplication<App>;
  /** Every request the API received since boot, in arrival order. */
  receivedRequests: ReceivedRequest[];
  /** Registers, confirms and logs in a user; returns the access token. */
  createConfirmedUser(email: string): Promise<string>;
  close(): Promise<void>;
}

/**
 * Records the body size of every request before any parser reads it. A
 * chunked body (no `Content-Length`) is counted from the stream itself.
 */
function recordRequestSizes(receivedRequests: ReceivedRequest[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const entry: ReceivedRequest = {
      method: req.method,
      path: req.originalUrl,
      bodyBytes: Number(req.headers['content-length'] ?? 0),
    };
    receivedRequests.push(entry);
    if (req.headers['content-length'] === undefined) {
      req.on('data', (chunk: Buffer) => {
        entry.bodyBytes += chunk.length;
      });
    }
    next();
  };
}

/** Boots the API (`AppModule`) with the same global pipes and filters as `main.ts`. */
export async function createE2eApp(): Promise<E2eApp> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleFixture.createNestApplication<INestApplication<App>>();
  const receivedRequests: ReceivedRequest[] = [];
  app.use(recordRequestSizes(receivedRequests));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(
    new DomainExceptionFilter(),
    new ValidationExceptionFilter(),
  );
  await app.init();

  const throttlerStorage =
    moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);

  async function createConfirmedUser(email: string): Promise<string> {
    const password = 'password123';
    throttlerStorage.storage.clear();
    const mailService = app.get(AuthService)['mailService'];
    let confirmationToken = '';
    jest
      .spyOn(mailService, 'sendConfirmationEmail')
      .mockImplementationOnce((_e: string, _n: string, t: string) => {
        confirmationToken = t;
        return Promise.resolve();
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: confirmationToken })
      .expect(204);
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    return (res.body as LoginResponse).access_token;
  }

  return {
    app,
    receivedRequests,
    createConfirmedUser,
    close: () => app.close(),
  };
}
