import { S3ServiceException } from '@aws-sdk/client-s3';
import { DomainException } from '../common/exceptions/domain.exception';

/** The multipart upload no longer exists: completed, aborted or expired. */
export class UploadNotFoundException extends DomainException {
  constructor() {
    super(
      'UPLOAD_NOT_FOUND',
      409,
      'The upload no longer exists in the storage (completed, aborted or expired)',
    );
  }
}

/** The media object is missing from the storage. */
export class MediaNotFoundException extends DomainException {
  constructor() {
    super('MEDIA_NOT_FOUND', 404, 'The media file was not found');
  }
}

/**
 * The storage did not answer within the deadline the caller gave the request
 * (an `AbortSignal.timeout`). Transient: the client may retry.
 */
export class StorageTimeoutException extends DomainException {
  constructor() {
    super(
      'STORAGE_TIMEOUT',
      503,
      'The storage did not answer in time; try again later',
    );
  }
}

/** S3 error names that mean "this upload id is unknown to the storage". */
const UPLOAD_NOT_FOUND_ERRORS = new Set(['NoSuchUpload']);

/**
 * S3 error names that mean "this key does not exist". `NotFound` is what the
 * SDK reports for a 404 without body (HEAD requests).
 */
const OBJECT_NOT_FOUND_ERRORS = new Set(['NoSuchKey', 'NotFound']);

/**
 * Turns the predictable storage errors into stable domain errors. Anything
 * else (unavailability, credentials, throttling) is returned unchanged so it
 * keeps surfacing as a 5xx.
 *
 * `signal` is the one the request was sent with. When it fired because of a
 * timeout (`AbortSignal.timeout`, reason `TimeoutError`), the error becomes
 * `StorageTimeoutException`, whatever shape the SDK gave the abort. A plain
 * abort (`AbortController.abort()`, reason `AbortError`) is left as is.
 */
export function translateStorageError(
  error: unknown,
  signal?: AbortSignal,
): unknown {
  if (signal?.aborted && isTimeoutReason(signal.reason)) {
    return new StorageTimeoutException();
  }
  if (!(error instanceof S3ServiceException)) {
    return error;
  }
  if (UPLOAD_NOT_FOUND_ERRORS.has(error.name)) {
    return new UploadNotFoundException();
  }
  if (OBJECT_NOT_FOUND_ERRORS.has(error.name)) {
    return new MediaNotFoundException();
  }
  return error;
}

/**
 * `AbortSignal.timeout` aborts with a `DOMException` named `TimeoutError`.
 * Checked by name, not `instanceof`: the DOMException may come from another
 * realm (Jest's sandbox), where `instanceof Error` is false.
 */
function isTimeoutReason(reason: unknown): boolean {
  return (
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { name?: unknown }).name === 'TimeoutError'
  );
}
