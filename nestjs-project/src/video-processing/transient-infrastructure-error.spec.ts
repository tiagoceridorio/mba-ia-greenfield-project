import { UnrecoverableError } from 'bullmq';
import { QueryFailedError } from 'typeorm';
import { isTransientInfrastructureError } from './transient-infrastructure-error';
import { VIDEO_PROCESSING_FAILURE_REASONS } from './video-processing.constants';
import { VideoProcessingFailure } from './video-processing.failure';

function withCode(code: string, message = `error ${code}`): Error {
  return Object.assign(new Error(message), { code });
}

function queryFailed(code: string): QueryFailedError {
  return new QueryFailedError('UPDATE videos', [], withCode(code));
}

describe('isTransientInfrastructureError', () => {
  it.each([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EAI_AGAIN',
  ])('should accept a socket/DNS error with code %s', (code) => {
    expect(isTransientInfrastructureError(withCode(code))).toBe(true);
  });

  it.each(['08000', '08003', '08006', '57P01', '57P02', '57P03'])(
    'should accept a Postgres error with SQLSTATE %s kept by QueryFailedError',
    (code) => {
      expect(isTransientInfrastructureError(queryFailed(code))).toBe(true);
    },
  );

  it.each([
    'Connection terminated unexpectedly',
    'Connection terminated due to connection timeout',
  ])('should accept the pg message without code "%s"', (message) => {
    expect(isTransientInfrastructureError(new Error(message))).toBe(true);
  });

  it('should accept an AggregateError whose errors refused the connection', () => {
    const error = Object.assign(
      new AggregateError([withCode('ECONNREFUSED'), withCode('ECONNREFUSED')]),
      { code: undefined },
    );

    expect(isTransientInfrastructureError(error)).toBe(true);
  });

  it('should accept a network error found in the cause chain', () => {
    const error = new Error('storage request failed', {
      cause: withCode('ENOTFOUND'),
    });

    expect(isTransientInfrastructureError(error)).toBe(true);
  });

  it.each([
    ['a unique violation', queryFailed('23505')],
    ['a lock timeout', queryFailed('55P03')],
    [
      'a plain error mentioning ECONNRESET only in the message',
      new Error('ECONNRESET'),
    ],
    [
      'the abort of the deadline',
      Object.assign(new Error('aborted'), {
        name: 'AbortError',
        code: 'ABORT_ERR',
      }),
    ],
    [
      'a storage 404',
      Object.assign(new Error('NotFound'), { name: 'NotFound' }),
    ],
    [
      'an unprocessable file',
      new VideoProcessingFailure(VIDEO_PROCESSING_FAILURE_REASONS.PROBE_FAILED),
    ],
    [
      'an UnrecoverableError',
      new UnrecoverableError(
        VIDEO_PROCESSING_FAILURE_REASONS.PROCESSING_TIMEOUT,
      ),
    ],
    ['a string', 'ECONNREFUSED'],
    ['null', null],
  ])('should reject %s', (_label, error) => {
    expect(isTransientInfrastructureError(error)).toBe(false);
  });

  it('should stop on a cyclic cause chain', () => {
    const error: Error & { cause?: unknown } = new Error('loop');
    error.cause = error;

    expect(isTransientInfrastructureError(error)).toBe(false);
  });
});
