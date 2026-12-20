import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListPartsCommand,
  type ListPartsCommandOutput,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
  type PutObjectCommandInput,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { createReadStream } from 'fs';
import { stat } from 'fs/promises';
import { setTimeout as sleep } from 'timers/promises';
import storageConfig from '../config/storage.config';
import {
  STORAGE_BUCKET_BOOTSTRAP,
  STORAGE_UPLOAD_FILE_PART_SIZE_BYTES,
} from './storage.constants';
import { translateStorageError } from './storage.exceptions';

export interface StoredPart {
  partNumber: number;
  etag: string;
  size: number;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface PendingMultipartUpload {
  key: string;
  uploadId: string;
  initiated: Date;
}

export interface ObjectMetadata {
  contentLength: number;
  contentType: string | undefined;
}

export interface PublicGetOptions {
  responseContentType?: string;
  responseContentDisposition?: string;
}

/**
 * Único ponto de acesso ao object storage. Todas as operações usam o endpoint
 * interno; URLs entregues ao cliente são assinadas pelo endpoint público, e as
 * URLs do worker, pelo interno.
 *
 * Erros previsíveis das operações de upload e de objeto viram erros de domínio
 * (`storage.exceptions.ts`): upload inexistente → `UploadNotFoundException`;
 * objeto inexistente → `MediaNotFoundException`. Os demais (storage fora do
 * ar, credencial errada etc.) passam como vieram e seguem como 5xx.
 */
@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorageService.name);
  private readonly internalClient: S3Client;
  private readonly publicSigningClient: S3Client;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    this.internalClient = this.buildClient(config.internalEndpoint);
    this.publicSigningClient = this.buildClient(config.publicEndpoint);
  }

  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
  }

  onModuleDestroy(): void {
    this.internalClient.destroy();
    this.publicSigningClient.destroy();
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const result = await this.internalClient.send(
      new CreateMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!result.UploadId) {
      throw new Error(`Storage did not return an UploadId for key ${key}`);
    }
    return result.UploadId;
  }

  /** `signal` aborts the requests (see `translateStorageError`). */
  async listParts(
    key: string,
    uploadId: string,
    signal?: AbortSignal,
  ): Promise<StoredPart[]> {
    const parts: StoredPart[] = [];
    let partNumberMarker: string | undefined;
    do {
      const page = await this.sendListParts(key, uploadId, partNumberMarker, {
        signal,
      });
      for (const part of page.Parts ?? []) {
        parts.push({
          partNumber: part.PartNumber ?? 0,
          etag: part.ETag ?? '',
          size: part.Size ?? 0,
        });
      }
      partNumberMarker = page.IsTruncated
        ? page.NextPartNumberMarker
        : undefined;
    } while (partNumberMarker);
    return parts;
  }

  /**
   * Fails with `UploadNotFoundException` when the multipart upload is no
   * longer open. Signing a URL is local (no storage call), so this is the
   * only way to know the upload still accepts parts.
   */
  async assertMultipartUploadExists(
    key: string,
    uploadId: string,
  ): Promise<void> {
    await this.sendListParts(key, uploadId, undefined, { maxParts: 1 });
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPart[],
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.internalClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [...parts]
              .sort((a, b) => a.partNumber - b.partNumber)
              .map((part) => ({
                PartNumber: part.partNumber,
                ETag: part.etag,
              })),
          },
        }),
        { abortSignal: signal },
      );
    } catch (error) {
      throw translateStorageError(error, signal);
    }
  }

  async abortMultipartUpload(
    key: string,
    uploadId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.internalClient.send(
        new AbortMultipartUploadCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
        }),
        { abortSignal: signal },
      );
    } catch (error) {
      throw translateStorageError(error, signal);
    }
  }

  /**
   * O MinIO só aplica `Prefix` em ListMultipartUploads quando ele é a chave
   * exata do objeto (prefixo parcial devolve lista vazia). Por isso a listagem
   * é feita sem `Prefix` e o filtro por prefixo acontece aqui.
   */
  async listMultipartUploads(
    prefix: string,
  ): Promise<PendingMultipartUpload[]> {
    const uploads: PendingMultipartUpload[] = [];
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    let truncated = false;
    do {
      const page = await this.internalClient.send(
        new ListMultipartUploadsCommand({
          Bucket: this.config.bucket,
          KeyMarker: keyMarker,
          UploadIdMarker: uploadIdMarker,
        }),
      );
      for (const upload of page.Uploads ?? []) {
        if (
          upload.Key?.startsWith(prefix) &&
          upload.UploadId &&
          upload.Initiated
        ) {
          uploads.push({
            key: upload.Key,
            uploadId: upload.UploadId,
            initiated: upload.Initiated,
          });
        }
      }
      truncated = page.IsTruncated === true;
      keyMarker = page.NextKeyMarker;
      uploadIdMarker = page.NextUploadIdMarker;
    } while (truncated && (keyMarker || uploadIdMarker));
    return uploads;
  }

  /**
   * `signal` aborts the request: the promise rejects with `AbortError`, or
   * with `StorageTimeoutException` when the signal was a timeout.
   */
  async headObject(key: string, signal?: AbortSignal): Promise<ObjectMetadata> {
    try {
      const result = await this.internalClient.send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }),
        { abortSignal: signal },
      );
      return {
        contentLength: result.ContentLength ?? 0,
        contentType: result.ContentType,
      };
    } catch (error) {
      throw translateStorageError(error, signal);
    }
  }

  /** A timeout of `signal` rejects with `StorageTimeoutException`. */
  async deleteObject(key: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.internalClient.send(
        new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }),
        { abortSignal: signal },
      );
    } catch (error) {
      throw translateStorageError(error, signal);
    }
  }

  /** `signal` aborts the request: the promise rejects with `AbortError`. */
  async putObject(
    key: string,
    body: PutObjectCommandInput['Body'],
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.internalClient.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
      { abortSignal: signal },
    );
  }

  async uploadFile(
    key: string,
    filePath: string,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const { size } = await stat(filePath);
    const abortController = new AbortController();
    const forwardAbort = (): void => abortController.abort();
    if (signal?.aborted) {
      abortController.abort();
    } else {
      signal?.addEventListener('abort', forwardAbort, { once: true });
    }

    try {
      const upload = new Upload({
        client: this.internalClient,
        params: {
          Bucket: this.config.bucket,
          Key: key,
          Body: createReadStream(filePath),
          ContentLength: size,
          ContentType: contentType,
        },
        partSize: STORAGE_UPLOAD_FILE_PART_SIZE_BYTES,
        leavePartsOnError: false,
        abortController,
      });
      await upload.done();
    } finally {
      signal?.removeEventListener('abort', forwardAbort);
    }
  }

  async presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    contentLength: number,
  ): Promise<string> {
    return getSignedUrl(
      this.publicSigningClient,
      new UploadPartCommand({
        Bucket: this.config.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ContentLength: contentLength,
      }),
      {
        expiresIn: this.config.publicUrlTtlSeconds,
        signableHeaders: new Set(['content-length']),
      },
    );
  }

  async presignPublicGet(
    key: string,
    options: PublicGetOptions = {},
  ): Promise<string> {
    return getSignedUrl(
      this.publicSigningClient,
      new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        ResponseContentType: options.responseContentType,
        ResponseContentDisposition: options.responseContentDisposition,
      }),
      { expiresIn: this.config.publicUrlTtlSeconds },
    );
  }

  /** Uso exclusivo do worker: a URL tem o host interno e nunca sai do processo. */
  async presignInternalGet(key: string): Promise<string> {
    return getSignedUrl(
      this.internalClient,
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
      { expiresIn: this.config.internalUrlTtlSeconds },
    );
  }

  private async sendListParts(
    key: string,
    uploadId: string,
    partNumberMarker: string | undefined,
    { maxParts, signal }: { maxParts?: number; signal?: AbortSignal } = {},
  ): Promise<ListPartsCommandOutput> {
    try {
      return await this.internalClient.send(
        new ListPartsCommand({
          Bucket: this.config.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumberMarker: partNumberMarker,
          MaxParts: maxParts,
        }),
        { abortSignal: signal },
      );
    } catch (error) {
      throw translateStorageError(error, signal);
    }
  }

  private buildClient(endpoint: string): S3Client {
    return new S3Client({
      endpoint,
      forcePathStyle: true,
      region: this.config.region,
      credentials: {
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
      },
      // Sem isso o SDK acrescenta parâmetros de checksum às URLs pré-assinadas,
      // que o cliente do navegador não tem como satisfazer.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  private async ensureBucket(): Promise<void> {
    const bucket = this.config.bucket;
    for (
      let attempt = 1;
      attempt <= STORAGE_BUCKET_BOOTSTRAP.MAX_ATTEMPTS;
      attempt++
    ) {
      try {
        await this.internalClient.send(
          new HeadBucketCommand({ Bucket: bucket }),
        );
        return;
      } catch (error) {
        if (isNotFound(error)) {
          await this.createBucket(bucket);
          return;
        }
        if (attempt === STORAGE_BUCKET_BOOTSTRAP.MAX_ATTEMPTS) {
          throw error;
        }
        this.logger.warn(
          `Storage not ready (attempt ${attempt}/${STORAGE_BUCKET_BOOTSTRAP.MAX_ATTEMPTS}): ${describeError(error)}`,
        );
        await sleep(STORAGE_BUCKET_BOOTSTRAP.RETRY_DELAY_MS);
      }
    }
  }

  private async createBucket(bucket: string): Promise<void> {
    try {
      await this.internalClient.send(
        new CreateBucketCommand({ Bucket: bucket }),
      );
      this.logger.log(`Bucket ${bucket} created`);
    } catch (error) {
      // Outra instância criou o bucket entre o HeadBucket e o CreateBucket.
      if (
        error instanceof S3ServiceException &&
        error.name === 'BucketAlreadyOwnedByYou'
      ) {
        return;
      }
      throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    error.$metadata.httpStatusCode === 404
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : 'unknown';
}
