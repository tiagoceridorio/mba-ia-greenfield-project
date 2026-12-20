import {
  NoSuchKey,
  NoSuchUpload,
  NotFound,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import {
  MediaNotFoundException,
  translateStorageError,
  UploadNotFoundException,
} from './storage.exceptions';

function s3Error(name: string, httpStatusCode: number): S3ServiceException {
  return new S3ServiceException({
    name,
    $fault: httpStatusCode >= 500 ? 'server' : 'client',
    $metadata: { httpStatusCode },
    message: name,
  });
}

describe('translateStorageError', () => {
  it('should map NoSuchUpload to UPLOAD_NOT_FOUND (409)', () => {
    const translated = translateStorageError(
      new NoSuchUpload({ message: 'gone', $metadata: { httpStatusCode: 404 } }),
    );

    expect(translated).toBeInstanceOf(UploadNotFoundException);
    expect(translated).toMatchObject({
      errorCode: 'UPLOAD_NOT_FOUND',
      httpStatus: 409,
    });
  });

  it.each([
    [
      'NoSuchKey',
      new NoSuchKey({ message: 'missing', $metadata: { httpStatusCode: 404 } }),
    ],
    [
      'NotFound (HEAD without body)',
      new NotFound({ message: 'missing', $metadata: { httpStatusCode: 404 } }),
    ],
  ])('should map %s to MEDIA_NOT_FOUND (404)', (_label, error) => {
    const translated = translateStorageError(error);

    expect(translated).toBeInstanceOf(MediaNotFoundException);
    expect(translated).toMatchObject({
      errorCode: 'MEDIA_NOT_FOUND',
      httpStatus: 404,
    });
  });

  it.each([
    ['ServiceUnavailable', 503],
    ['InternalError', 500],
    ['AccessDenied', 403],
  ])('should keep %s (%i) unchanged so it stays a 5xx', (name, status) => {
    const original = s3Error(name, status);

    expect(translateStorageError(original)).toBe(original);
  });

  it('should keep a network error (storage unreachable) unchanged', () => {
    const original = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });

    expect(translateStorageError(original)).toBe(original);
  });
});
