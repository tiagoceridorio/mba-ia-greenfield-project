import { DomainException } from '../common/exceptions/domain.exception';

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class ChannelNotFoundException extends DomainException {
  constructor() {
    super('CHANNEL_NOT_FOUND', 404, 'The authenticated user has no channel');
  }
}

export class InvalidVideoStateException extends DomainException {
  constructor() {
    super('INVALID_VIDEO_STATE', 409, 'The video is not waiting for an upload');
  }
}

/**
 * Another complete/cancel of the same upload holds the row lock past
 * `VIDEO_ROW_LOCK_TIMEOUT`. Transient: the client may retry.
 */
export class UploadInProgressException extends DomainException {
  constructor() {
    super(
      'UPLOAD_IN_PROGRESS',
      409,
      'Another operation on this upload is in progress; try again later',
    );
  }
}

export class InvalidPartNumberException extends DomainException {
  constructor(partCount: number) {
    super(
      'INVALID_PART_NUMBER',
      400,
      `part_number must be between 1 and ${partCount}`,
    );
  }
}

export class UploadIncompleteException extends DomainException {
  constructor() {
    super(
      'UPLOAD_INCOMPLETE',
      409,
      'Not every part was uploaded with the signed size',
    );
  }
}

export class UploadSizeMismatchException extends DomainException {
  constructor() {
    super(
      'UPLOAD_SIZE_MISMATCH',
      422,
      'The uploaded file size differs from the declared size',
    );
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'The video is not ready yet');
  }
}
