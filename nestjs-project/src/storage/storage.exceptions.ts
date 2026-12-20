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
 */
export function translateStorageError(error: unknown): unknown {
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
