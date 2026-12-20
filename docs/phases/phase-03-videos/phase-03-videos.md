---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-20T16:14:15-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-20T16:14:17-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-20T16:13:53-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-20T13:44:31-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Entregar no `nestjs-project/` o serviço de armazenamento de arquivos (vídeos e thumbnails) e o serviço de processamento em segundo plano (filas), com upload de vídeos de até 10GB direto para o storage sem impacto na performance da API, pré-cadastro automático do vídeo como rascunho ao iniciar o upload, processamento automático após o upload (extração de duração e metadados e geração de thumbnail a partir de um frame), URL única por vídeo sem conflito, reprodução via streaming sem download completo e download do vídeo pelo usuário — partindo de uma linha de base com suíte de testes e lint verdes.

---

## Step Implementations

### SI-03.0 — Linha de base verde

**Description:** Corrige os defeitos da base medidos em 20/12/2026 sobre `main` `8459b2f` que impedem a DoD (suíte + lint verdes): a migração de teste não é repetível em série, as suítes de integração que dividem o banco falham em paralelo, o jest não termina sem `--forceExit` e `npm run lint` tem 150 erros e 40 avisos. Pré-requisito de todos os outros SIs da fase — nenhum SI de vídeo começa sobre base vermelha. Todos os comandos rodam dentro do container (`docker compose exec nestjs-api ...`).

**Technical actions:**

1. Corrigir `src/database/migrations.integration-spec.ts` — o `beforeAll` passa a executar os `DROP` em sequência (`for … of` com `await`, sem `Promise.all` de queries num único client) e, depois das tabelas e de `migrations`, apaga os tipos enum do schema `public` (`SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype = 'e'` → `DROP TYPE IF EXISTS "<typname>" CASCADE`), eliminando o `type "verification_tokens_type_enum" already exists` e cobrindo os enums que fases futuras criarem.
2. Serializar as suítes que dividem o banco — `package.json`: `"test": "jest --runInBand"` e `"test:e2e": "jest --config ./test/jest-e2e.json --runInBand"` (o `nestjs-project/CLAUDE.md` já exige `--runInBand`; o script de e2e não aplicava). `test:integration` continua como está.
3. Eliminar o handle aberto — localizar com `docker compose exec nestjs-api npx jest --runInBand --detectOpenHandles` e fechar a origem no `afterAll` da suíte responsável (`dataSource.destroy()`, `app.close()`, `module.close()` ou fechamento do transport do mailer), sem `--forceExit` em script nem em config.
4. Zerar `npm run lint` com tipagem, sem desligar regras nem adicionar `eslint-disable`: `no-unsafe-*` (164) → tipar `response.body` do supertest com interfaces/DTOs de resposta (`as LoginResponse` etc.), `dataSource.query<T>()` tipado e `QueryFailedError` com tipo do driver (`QueryFailedError<DatabaseError>` de `pg`) em vez de `as any`; `unbound-method` (19) → asserções sobre `jest.fn()` guardados em variáveis tipadas (`const sendMail = jest.fn()`) ou `jest.mocked(...)`; `require-await` (4) → remover `async` sem `await` ou devolver a `Promise` direto; `no-unused-vars` (2) → remover as variáveis.
5. Registrar a linha de base: rodar `npm test` duas vezes seguidas, `npm run test:e2e`, `npx tsc --noEmit` e `npm run lint` no container e anotar a contagem de suítes/testes no `progress.md` da fase.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Migrations (`CreateUsersAndChannels`, `CreateAuthTokens`) | Integration: apply + revert repetíveis em série, com drop de tabelas e tipos enum | `nestjs-project/src/database/migrations.integration-spec.ts` |

Os demais arquivos de teste tocados pela ação 4 só mudam tipagem; nenhum comportamento novo é testado.

**Dependencies:** none

**Acceptance criteria:**

- `docker compose exec nestjs-api npm test` sai com código 0, todas as suítes passam (incluindo `migrations.integration-spec.ts`) e o processo do jest termina sozinho, sem `--forceExit`.
- Uma segunda execução de `npm test` logo em seguida, sobre o mesmo banco, passa com a mesma contagem de testes.
- `docker compose exec nestjs-api npm run test:e2e` sai com código 0.
- `docker compose exec nestjs-api npm run lint` reporta 0 errors e 0 warnings, com `eslint.config.mjs` inalterado e nenhum comentário `eslint-disable` novo no diff.
- `docker compose exec nestjs-api npx tsc --noEmit` sai com código 0.

---

### SI-03.1 — Infra: dependências e namespaces de configuração (storage, queue, video)

**Description:** Instala as bibliotecas decididas para fila e storage e cria os três namespaces de configuração da fase, validados pelo schema Joi existente, para que os SIs seguintes injetem configuração tipada em vez de ler `process.env`.

**Technical actions:**

1. Instalar no container, com versões exatas: `bullmq`, `@nestjs/bullmq` (release compatível com `@nestjs/core ^11`) (per `phase-03-videos/TD-04`), `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` (per `phase-03-videos/TD-13`) e `@aws-sdk/lib-storage` (mesma linha v3, per `phase-03-videos/TD-06`) — `docker compose exec nestjs-api npm install …`; conferir no context7 a API da versão instalada antes de usar (library-refs não tem versão fixada).
2. Criar `src/config/storage.config.ts` (`registerAs('storage', …)`: `internalEndpoint`, `publicEndpoint`, `region`, `accessKeyId`, `secretAccessKey`, `bucket`, `internalUrlTtlSeconds`, `publicUrlTtlSeconds`), `src/config/queue.config.ts` (`registerAs('queue', …)`: `host`, `port`, `prefix`) e `src/config/video.config.ts` (`registerAs('video', …)`: `maxSizeBytes`, `partSizeBytes`, `processingTimeoutMs`, `processingAttempts`, `sweepIntervalMs`, `staleUploadHours`, `scratchDir`) (inherited `phase-01-configuracao-base/TD-01`, `phase-01-configuracao-base/TD-03`).
3. Estender `src/config/env.validation.ts` (inherited `phase-01-configuracao-base/TD-02`): `STORAGE_INTERNAL_ENDPOINT` (uri, default `http://minio:9000`), `STORAGE_PUBLIC_ENDPOINT` (uri, required), `STORAGE_REGION` (default `us-east-1`), `STORAGE_ACCESS_KEY`/`STORAGE_SECRET_KEY` (required), `STORAGE_BUCKET` (default `streamtube-videos`), `STORAGE_INTERNAL_URL_TTL_SECONDS` (default `21600`), `STORAGE_PUBLIC_URL_TTL_SECONDS` (default `900`), `QUEUE_HOST` (default `valkey`), `QUEUE_PORT` (default `6379`), `QUEUE_PREFIX` (default `streamtube`), `VIDEO_MAX_SIZE_BYTES` (default `10737418240`), `VIDEO_PART_SIZE_BYTES` (default `67108864`, mínimo 5 MiB), `VIDEO_PROCESSING_TIMEOUT_MS` (default `7200000`), `VIDEO_PROCESSING_ATTEMPTS` (default `3`), `VIDEO_SWEEP_INTERVAL_MS` (default `900000`), `VIDEO_STALE_UPLOAD_HOURS` (default `24`), `VIDEO_SCRATCH_DIR` (default `/var/tmp/streamtube`); regra cruzada (`.custom`) que rejeita `VIDEO_PROCESSING_TIMEOUT_MS >= STORAGE_INTERNAL_URL_TTL_SECONDS * 1000` e `ceil(VIDEO_MAX_SIZE_BYTES / VIDEO_PART_SIZE_BYTES) > 10000` (per `phase-03-videos/TD-02`, `phase-03-videos/TD-12`).
4. Registrar `storageConfig`, `queueConfig` e `videoConfig` no `load` do `ConfigModule.forRoot` em `src/app.module.ts`.
5. Atualizar `.env.example` e `.env` com as chaves novas, usando nomes de serviço do Compose (`minio`, `valkey`) para conexões entre containers; `STORAGE_PUBLIC_ENDPOINT=http://localhost:9000` é a exceção deliberada — é o host que o navegador alcança e só é usado para assinar URLs entregues ao cliente, nunca para conexão do container (per `phase-03-videos/TD-12`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `envValidationSchema` (chaves de storage/queue/video) | Integration: defaults, obrigatórias ausentes, regras cruzadas timeout × TTL e limite de 10000 partes | `nestjs-project/src/config/env.validation.integration-spec.ts` |

**Dependencies:** SI-03.0 — linha de base verde é pré-requisito de todos os SIs

**Acceptance criteria:**

- Validar o schema sem `STORAGE_ACCESS_KEY` ou sem `STORAGE_PUBLIC_ENDPOINT` falha com erro que nomeia a chave ausente.
- Validar o schema só com as chaves obrigatórias produz `VIDEO_PART_SIZE_BYTES = 67108864`, `VIDEO_PROCESSING_TIMEOUT_MS = 7200000`, `VIDEO_SWEEP_INTERVAL_MS = 900000` e `QUEUE_HOST = 'valkey'`.
- `VIDEO_PROCESSING_TIMEOUT_MS = 21600000` com `STORAGE_INTERNAL_URL_TTL_SECONDS = 21600` é rejeitado.
- `VIDEO_PART_SIZE_BYTES = 1048576` com `VIDEO_MAX_SIZE_BYTES = 10737418240` é rejeitado (abaixo de 5 MiB e acima de 10000 partes).
- `docker compose exec nestjs-api npm ls bullmq @nestjs/bullmq @aws-sdk/client-s3 @aws-sdk/s3-request-presigner @aws-sdk/lib-storage` lista as cinco dependências sem erro de peer.

---

### SI-03.2 — Infra: MinIO, Valkey e FFmpeg no ambiente Compose

**Description:** Sobe a infraestrutura real de storage e fila no `compose.yaml` e coloca `ffmpeg`/`ffprobe` na imagem de desenvolvimento, base para os testes de integração e e2e contra a infraestrutura do Compose.

**Technical actions:**

1. Adicionar o serviço `minio` ao `nestjs-project/compose.yaml` com a imagem `cgr.dev/chainguard/minio` fixada por **digest** (`image: cgr.dev/chainguard/minio@sha256:<digest>`, obtido com `docker pull` + `docker inspect --format '{{index .RepoDigests 0}}'`), `command: server /data --console-address :9001`, `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` vindos do `.env` (mesmos valores de `STORAGE_ACCESS_KEY`/`STORAGE_SECRET_KEY`), portas `9000` e `9001`, volume nomeado `minio-data` e healthcheck em `/minio/health/ready` com a ferramenta disponível na imagem (per `phase-03-videos/TD-14`).
2. Adicionar o serviço `valkey` com `valkey/valkey:8-alpine`, `command: valkey-server --appendonly yes`, porta `6379`, volume nomeado `valkey-data` e healthcheck `valkey-cli ping` (per `phase-03-videos/TD-04`).
3. Fazer `nestjs-api` depender de `minio` e `valkey` (`condition: service_healthy`, ou `service_started` para `minio` se a imagem não tiver cliente HTTP para o healthcheck — nesse caso o bootstrap do bucket do SI-03.3 tem retry).
4. Instalar `ffmpeg` (traz `ffprobe`) no `Dockerfile.dev` (`apt install -y procps curl ffmpeg`) e reconstruir a imagem (`docker compose build nestjs-api`) (per `phase-03-videos/TD-06`, `phase-03-videos/TD-15`).

**Tests:** _(empty — Infra)_

**Dependencies:** SI-03.1 — as chaves `MINIO_ROOT_*`/`STORAGE_*` do `.env` são definidas lá

**Acceptance criteria:**

- `docker compose ps` mostra `db`, `mailpit`, `minio`, `valkey` e `nestjs-api` em execução, com `minio` e `valkey` saudáveis quando têm healthcheck.
- `docker compose exec valkey valkey-cli ping` responde `PONG`.
- `curl -f http://localhost:9000/minio/health/ready` no host responde `200`.
- `docker compose exec nestjs-api ffprobe -version` e `docker compose exec nestjs-api ffmpeg -version` saem com código 0.
- A linha `image:` do serviço `minio` no `compose.yaml` contém `@sha256:`.

---

### SI-03.3 — StorageService (S3/MinIO) com presigners interno e público

**Description:** Cria o `StorageModule`, dono único do acesso ao object storage (vídeos e thumbnails): operações pelo endpoint interno, URLs para o cliente assinadas pelo endpoint público e URLs para o worker assinadas pelo endpoint interno, com bootstrap idempotente do bucket privado.

**Technical actions:**

1. Criar `src/storage/storage.module.ts` (exporta `StorageService`) e `src/storage/storage.service.ts` com dois `S3Client` (`forcePathStyle: true`, `region`, credenciais de `storageConfig`): `internalClient` com `endpoint` = `STORAGE_INTERNAL_ENDPOINT` (`http://minio:9000`) para todas as operações, e `publicSigningClient` com `endpoint` = `STORAGE_PUBLIC_ENDPOINT`, usado **só** para assinar (per `phase-03-videos/TD-12`, `phase-03-videos/TD-13`).
2. Implementar as operações multipart pelo `internalClient`: `createMultipartUpload(key, contentType)` → `UploadId`, `listParts(key, uploadId)`, `completeMultipartUpload(key, uploadId, parts)`, `abortMultipartUpload(key, uploadId)`, `listMultipartUploads(prefix)` (paginado, devolve `{ key, uploadId, initiated }`) (per `phase-03-videos/TD-01`, `phase-03-videos/TD-03`).
3. Implementar as operações de objeto: `headObject(key)` → `{ contentLength, contentType }`, `deleteObject(key)`, `putObject(key, body, contentType)` (thumbnail) e `uploadFile(key, filePath, contentType, signal)` com `Upload` de `@aws-sdk/lib-storage` sobre o `internalClient` (`Body: createReadStream`, `ContentLength` via `fs.stat`, `partSize` 64 MiB, `leavePartsOnError: false`, `abortController` ligado ao `signal`) (per `phase-03-videos/TD-06`).
4. Implementar os presigners com `getSignedUrl`: `presignUploadPart(key, uploadId, partNumber, contentLength)` no `publicSigningClient` com `ContentLength` no comando e `signableHeaders: new Set(['content-length'])`, TTL `publicUrlTtlSeconds` (per `phase-03-videos/TD-02`); `presignPublicGet(key, { responseContentType, responseContentDisposition })` no `publicSigningClient`, TTL `publicUrlTtlSeconds` (per `phase-03-videos/TD-11`); `presignInternalGet(key)` no `internalClient`, TTL `internalUrlTtlSeconds` (6 h), para uso exclusivo do worker (per `phase-03-videos/TD-12` revisão IC-1).
5. Bootstrap do bucket em `onModuleInit`: `HeadBucketCommand` → se não existe, `CreateBucketCommand`; idempotente e com retry curto (até 10 tentativas, 1 s) enquanto o MinIO sobe (per `phase-03-videos/TD-14`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageModule` | Unit: compilation test | `nestjs-project/src/storage/storage.module.spec.ts` |
| `StorageService` | Integration (MinIO real do Compose): multipart round-trip, `Content-Length` assinado imposto pelo MinIO, `presignPublicGet` com `Range` → 206, host das URLs interna × pública, bootstrap idempotente | `nestjs-project/src/storage/storage.service.integration-spec.ts` |

Na integração, o teste roda dentro do container `nestjs-api` e configura `publicEndpoint = http://minio:9000` para as chamadas HTTP; a separação de host é verificada assinando com um endpoint público distinto e inspecionando a URL, sem requisição.

**Dependencies:** SI-03.2 — MinIO no Compose; SI-03.1 — `storageConfig`

**Acceptance criteria:**

- Criar multipart, enviar 2 partes pelas URLs de `presignUploadPart` e completar produz um objeto cujo `headObject` retorna o tamanho somado das partes.
- Um `PUT` numa URL de `presignUploadPart` com corpo de tamanho diferente do `contentLength` assinado é rejeitado pelo MinIO com status `4xx` e a parte não aparece em `listParts`.
- Um `GET` com `Range: bytes=0-99` numa URL de `presignPublicGet` retorna `206` e 100 bytes.
- A URL de `presignUploadPart`/`presignPublicGet` tem o host de `STORAGE_PUBLIC_ENDPOINT` e expira em 900 s; a de `presignInternalGet` tem o host `minio:9000` e expira em 21600 s.
- Inicializar o módulo duas vezes contra um bucket já existente não falha e não recria o bucket.
- `abortMultipartUpload` remove o upload de `listMultipartUploads`.

---

### SI-03.4 — Entidade Video e migration

**Description:** Cria a entidade `Video` e a tabela `videos` conforme `### Data Model → Video`, com status em enum único, slug único e as colunas de metadados do processamento, dentro de um `VideosModule` próprio.

**Technical actions:**

1. Criar `src/videos/entities/video.entity.ts` com os campos de `### Data Model → Video` verbatim — `status` como enum `VideoStatus` (`rascunho`, `processando`, `pronto`, `erro`, default `rascunho`) (per `phase-03-videos/TD-09`), `slug` `varchar(11)` unique (per `phase-03-videos/TD-10`), colunas de metadados (per `phase-03-videos/TD-07`), `ManyToOne` para `Channel` com `JoinColumn({ name: 'channel_id' })` e `onDelete: 'CASCADE'`, `bigint` com `ValueTransformer` para `number`.
2. Gerar a migration `src/database/migrations/<timestamp>-CreateVideos.ts` (`npm run migration:generate`) e revisar: tipo `videos_status_enum`, `CHECK` de `declared_size_bytes`, FK, unique de `slug`, índice em `channel_id`, índice em `(status, processing_started_at)` e índice parcial em `created_at WHERE upload_id IS NOT NULL`; `down` apaga tabela e tipo.
3. Criar `src/videos/videos.module.ts` com `TypeOrmModule.forFeature([Video])` e registrar `VideosModule` em `AppModule`.
4. Atualizar `src/database/migrations.integration-spec.ts` (lista de migrations, `MANAGED_TABLES` com `videos`, expectativa de 3 migrations) e `cleanAllTables` em `src/test/create-test-data-source.ts` (apaga `videos` antes de `channels`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `Video` | Integration: constraints (unique `slug`, FK cascade, `CHECK` de tamanho), defaults (`status = rascunho`), enum | `nestjs-project/src/videos/entities/video.entity.integration-spec.ts` |
| Migrations | Integration: apply/revert incluindo `CreateVideos` | `nestjs-project/src/database/migrations.integration-spec.ts` |
| `VideosModule` | Unit: compilation test | `nestjs-project/src/videos/videos.module.spec.ts` |

**Dependencies:** SI-03.0 — migração de teste repetível com drop de enums

**Acceptance criteria:**

- Inserir um vídeo sem `status` grava `rascunho`.
- Inserir dois vídeos com o mesmo `slug` falha com violação `23505`.
- Inserir um vídeo com `declared_size_bytes = 10737418241` falha com violação de `CHECK`; com `10737418240` é aceito e lido de volta como o `number` `10737418240`.
- Apagar o canal apaga os vídeos dele.
- `npm run migration:run` seguido de `npm run migration:revert` deixa o banco sem a tabela `videos` e sem o tipo `videos_status_enum`.

---

### SI-03.5 — Fila BullMQ e produtor de processamento

**Description:** Conecta a aplicação ao Valkey via `@nestjs/bullmq`, registra as filas `video-processing` e `video-maintenance` e cria o produtor `VideoProcessingQueue`, com dedup por `jobId = videoId` e re-enfileiramento seguro para o sweeper.

**Technical actions:**

1. Criar `src/queue/queue.module.ts` (`QueueModule`) com `BullModule.forRootAsync({ imports: [ConfigModule], inject: [queueConfig.KEY], useFactory })` → `{ connection: { host, port }, prefix }` (chave `connection`, não `redis`) e importá-lo em `AppModule` (per `phase-03-videos/TD-04`).
2. Criar `src/videos/queue/video-queue.constants.ts` (`VIDEO_PROCESSING_QUEUE = 'video-processing'`, `PROCESS_VIDEO_JOB = 'process-video'`, `VIDEO_MAINTENANCE_QUEUE = 'video-maintenance'`, `SWEEP_VIDEOS_JOB = 'sweep-videos'`, `VIDEO_SWEEPER_SCHEDULER_ID = 'video-sweeper'`) e `src/videos/queue/video-queue.module.ts` (`VideoQueueModule`: `BullModule.registerQueue` das duas filas; exporta `VideoProcessingQueue` e o `BullModule`), importado por `VideosModule`.
3. Criar `src/videos/queue/video-processing.queue.ts` (`VideoProcessingQueue`, `@InjectQueue(VIDEO_PROCESSING_QUEUE)`): `enqueue(videoId)` → `queue.add(PROCESS_VIDEO_JOB, { videoId }, { jobId: videoId, attempts: VIDEO_PROCESSING_ATTEMPTS, backoff: { type: 'exponential', delay: 10000 }, removeOnComplete: true, removeOnFail: 1000 })` (per `phase-03-videos/TD-08`); `requeue(videoId)` → `getJob(videoId)`: se `active`, devolve `false` sem mexer; se `completed`/`failed`/`waiting`/`delayed`, `job.remove()` (job ativo não pode ser removido) e então `enqueue`, devolvendo `true`; se não existe, `enqueue` e `true`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `QueueModule` | Unit: compilation test | `nestjs-project/src/queue/queue.module.spec.ts` |
| `VideoProcessingQueue` | Integration (Valkey real do Compose, `QUEUE_PREFIX` exclusivo do teste + `obliterate` no `afterAll`): opções do job, dedup, `requeue` por estado | `nestjs-project/src/videos/queue/video-processing.queue.integration-spec.ts` |

**Dependencies:** SI-03.2 — Valkey no Compose; SI-03.1 — `queueConfig`, `videoConfig`; SI-03.4 — `VideosModule` existe para importar `VideoQueueModule`

**Acceptance criteria:**

- `enqueue(videoId)` cria um job em `video-processing` com `id = videoId`, `data = { videoId }`, `attempts = 3` e backoff exponencial de 10000 ms.
- Chamar `enqueue` duas vezes para o mesmo `videoId` deixa um único job na fila.
- `requeue(videoId)` com o job anterior em `failed` remove o antigo e deixa um job novo em `waiting`, devolvendo `true`.
- `requeue(videoId)` com o job em `active` devolve `false` e não altera o job.
- A conexão usa o host `valkey` vindo de `QUEUE_HOST`; nenhuma referência a `localhost` no código ou no `.env`.

---

### SI-03.6 — Orquestração do upload no VideosService

**Description:** Implementa as regras de negócio do upload direto ao storage — pré-cadastro do rascunho com slug único e multipart aberto, assinatura de partes com tamanho fixo, complete com conferência de tamanho e envio ao processamento depois do commit, e abort — sem que nenhum byte do vídeo passe pela API.

**Technical actions:**

1. Criar `src/videos/slug.util.ts` — `generateSlug()` = `randomBytes(8).toString('base64url')` (11 caracteres `[A-Za-z0-9_-]`) (per `phase-03-videos/TD-10`) — e `src/videos/videos.exceptions.ts` com as exceções de `### Error Catalog` (`VIDEO_NOT_FOUND`, `CHANNEL_NOT_FOUND`, `INVALID_VIDEO_STATE`, `INVALID_PART_NUMBER`, `UPLOAD_INCOMPLETE`, `UPLOAD_SIZE_MISMATCH`, `VIDEO_NOT_READY`) estendendo `DomainException` (inherited `phase-02-auth/TD-07`).
2. Adicionar `ChannelsService.findByUserId(userId)` e exportar `ChannelsService` em `ChannelsModule`; `VideosModule` importa `ChannelsModule`, `StorageModule` e `VideoQueueModule` — o `VideosService` não lê o repositório de `Channel` diretamente.
3. Implementar `VideosService.createDraft(userId, { filename, size_bytes, mime_type })`: resolve o canal (`CHANNEL_NOT_FOUND`), gera `id` (uuid) e `original_key = videos/{id}/original`, abre o multipart com `StorageService.createMultipartUpload`, insere o rascunho com `declared_size_bytes`, `upload_id` e `slug`, repetindo o slug em `23505` na coluna `slug` (até 5 tentativas); devolve `{ id, slug, status, part_size, part_count }` (per `phase-03-videos/TD-01`, `phase-03-videos/TD-03`, `phase-03-videos/TD-09`, `phase-03-videos/TD-10`). `signPart(userId, id, partNumber)`: dono (`VIDEO_NOT_FOUND`), estado (`INVALID_VIDEO_STATE`), faixa (`INVALID_PART_NUMBER`), `content_length` = 64 MiB ou o resto na última parte, `StorageService.presignUploadPart` (per `phase-03-videos/TD-02`).
4. Implementar `completeUpload(userId, id)`: dono e estado; `listParts` precisa ter exatamente `part_count` partes com os tamanhos assinados (senão `UPLOAD_INCOMPLETE`, multipart preservado); `completeMultipartUpload`; `headObject` — se `contentLength ≠ declared_size_bytes`, `deleteObject`, grava `status = 'erro'`, `failure_reason = 'SIZE_MISMATCH'`, `upload_id = null` e lança `UPLOAD_SIZE_MISMATCH` (per `phase-03-videos/TD-02`); senão grava `status = 'processando'`, `upload_id = null`, `size_bytes`, `processing_started_at = now()` e, **depois do commit**, chama `VideoProcessingQueue.enqueue(id)` — falha no enqueue é registrada em log e não é propagada (o sweeper fecha o gap, per `phase-03-videos/TD-08`).
5. Implementar `abortUpload(userId, id)` (dono e estado; `abortMultipartUpload`; remove o rascunho) e `findBySlugForOwner(userId, slug)` (`VIDEO_NOT_FOUND` quando inexistente ou de outro canal, per `phase-03-videos/TD-11` revisão AMB-2).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `generateSlug` | Unit: tamanho 11, alfabeto URL-safe, valores distintos | `nestjs-project/src/videos/slug.util.spec.ts` |
| `VideosService` | Unit: ramos (colisão de slug, faixa de parte, última parte, partes incompletas, size mismatch, falha de enqueue não propagada, não-dono) com storage/queue/repos mockados | `nestjs-project/src/videos/videos.service.spec.ts` |
| `VideosService` | Integration (Postgres + MinIO + Valkey reais): rascunho persistido com multipart aberto, complete → `processando` + job enfileirado, abort | `nestjs-project/src/videos/videos.service.integration-spec.ts` |
| `ChannelsService.findByUserId` | Integration: canal encontrado / `null` | `nestjs-project/src/channels/channels.service.integration-spec.ts` |

**Dependencies:** SI-03.3 — `StorageService`; SI-03.4 — entidade `Video`; SI-03.5 — `VideoProcessingQueue`

**Acceptance criteria:**

- `createDraft` com `size_bytes = 10737418240` grava um vídeo `rascunho` com `slug` de 11 caracteres e `upload_id` preenchido, devolve `part_count = 160`, e o storage lista um multipart aberto em `videos/{id}/original`.
- `signPart` da última parte de um vídeo de `100000000` bytes devolve `content_length = 32891136`; `signPart` com `part_number = part_count + 1` lança `INVALID_PART_NUMBER`.
- `completeUpload` com todas as partes enviadas grava `status = 'processando'`, `upload_id = null`, `size_bytes` igual ao declarado e `processing_started_at` preenchido, e a fila `video-processing` passa a ter o job com `id` igual ao do vídeo.
- `completeUpload` com uma parte faltando lança `UPLOAD_INCOMPLETE`, mantém o vídeo em `rascunho` e o multipart continua listado no storage.
- `abortUpload` remove o rascunho do banco e o multipart deixa de ser listado no storage.
- Qualquer operação sobre um vídeo de outro canal lança `VIDEO_NOT_FOUND`.

---

### SI-03.7 — Endpoints de upload e leitura do vídeo

**Route:** POST /videos, POST /videos/:id/part-urls, POST /videos/:id/upload/complete, DELETE /videos/:id/upload, GET /videos/:slug
**Test Specs:** see `nestjs-project/specs/videos.plan.md`
**Authorization:** Authenticated; dono do canal nas rotas com `:id`/`:slug` (não-dono → 404)

**Description:** Expõe a orquestração do upload e a leitura do estado do vídeo pela API REST, com DTOs validados, documentação OpenAPI e o contrato de `### API Contracts` verbatim.

**Technical actions:**

1. Criar os DTOs em `src/videos/dto/`: `create-video.dto.ts` (`filename`, `size_bytes`, `mime_type` com `@IsString`/`@Length(1, 255)`, `@IsInt`/`@Min(1)`/`@Max(10737418240)`, `@Matches(/^video\//)`), `create-part-url.dto.ts` (`part_number` `@IsInt`/`@Min(1)`) e DTOs de resposta (`video-upload-session.dto.ts`, `part-url.dto.ts`, `video-status.dto.ts`, `video.dto.ts`) (inherited `phase-02-auth/TD-06`).
2. Criar `src/videos/videos.controller.ts` (`@Controller('videos')`) com as cinco rotas de `### API Contracts` (`POST /videos` → 201, `POST /videos/:id/part-urls` → 201, `POST /videos/:id/upload/complete` → 200 com `@HttpCode(200)`, `DELETE /videos/:id/upload` → 204, `GET /videos/:slug` → 200), `@CurrentUser()` para o `sub`, `ParseUUIDPipe` em `:id` e validação do `:slug` por `^[A-Za-z0-9_-]{11}$`, delegando tudo ao `VideosService` (per `phase-03-videos/TD-01`, `phase-03-videos/TD-10`, `phase-03-videos/TD-11`).
3. Documentar as rotas com `@ApiTags('videos')`, `@ApiBearerAuth`, `@ApiOperation` e `@ApiResponse` por status, incluindo o envelope de erro `ApiErrorEnvelopeDto` (inherited `openapi-docs-nestjs/TD-01`), e re-exportar `openapi.json` com `npm run openapi:export` (inherited `openapi-docs-nestjs/TD-02`).

**Tests:** _(empty — controller e DTOs são cobertos só por E2E, autorado no spec de /plan-test-specs)_

**Dependencies:** SI-03.6 — `VideosService`

**Acceptance criteria:**

- `POST /videos` com `{ "filename": "aula.mp4", "size_bytes": 10737418240, "mime_type": "video/mp4" }` e token válido retorna `201` com `id`, `slug` de 11 caracteres, `status: "rascunho"`, `part_size: 67108864` e `part_count: 160`.
- `POST /videos` com `size_bytes: 10737418241` ou `mime_type: "image/png"` retorna `400` com `error: "VALIDATION_ERROR"`; sem token retorna `401`.
- `POST /videos/:id/part-urls` com `{ "part_number": 1 }` retorna `201` com `url` no host do endpoint público do storage, `content_length` e `expires_in: 900`; com `part_number` acima de `part_count` retorna `400` com `error: "INVALID_PART_NUMBER"`.
- `POST /videos/:id/upload/complete` depois de enviar todas as partes retorna `200` com `status: "processando"`; com parte faltando retorna `409` com `error: "UPLOAD_INCOMPLETE"`; repetido depois de concluído retorna `409` com `error: "INVALID_VIDEO_STATE"`.
- `DELETE /videos/:id/upload` de um rascunho retorna `204` e um `GET /videos/:slug` seguinte retorna `404` com `error: "VIDEO_NOT_FOUND"`.
- `GET /videos/:slug` do dono retorna `200` com `status` e os campos de metadados; de outro usuário autenticado retorna `404` com `error: "VIDEO_NOT_FOUND"`.
- `GET /api/docs-json` (com `SWAGGER_ENABLED=true`) e o `openapi.json` exportado contêm as cinco rotas com as respostas de erro documentadas.

---

### SI-03.8 — Wrapper tipado de FFmpeg/ffprobe

**Description:** Cria o `FfmpegModule`, um wrapper tipado sobre `child_process.spawn` para `ffprobe` (metadados), extração de thumbnail e remux faststart, lendo a entrada por URL (Range) e respeitando um `AbortSignal` — sem dependência de biblioteca de terceiros.

**Technical actions:**

1. Criar `src/ffmpeg/process-runner.ts` — `runProcess(command, args, { signal })`: `spawn` sem shell, coleta `stdout` e as últimas linhas de `stderr`, rejeita com `ProcessFailedError` (exit code + stderr) e, no abort do `signal`, mata o processo (`SIGKILL`) e rejeita com erro `name === 'AbortError'` (per `phase-03-videos/TD-06`).
2. Criar `src/ffmpeg/ffprobe-parser.ts` — converte a saída `ffprobe -v error -print_format json -show_format -show_streams` em `ProbeResult` tipado: `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec` (null sem stream de áudio), `container_format`, `bitrate`; lança `ProbeParseError` quando não há stream de vídeo (per `phase-03-videos/TD-07` revisão AMB-3).
3. Criar `src/ffmpeg/ffmpeg.service.ts` + `ffmpeg.module.ts`: `probe(inputUrl, signal)`; `extractThumbnail(inputUrl, atSeconds, outputPath, signal)` = `ffmpeg -ss <t> -i <url> -frames:v 1 -vf scale=1280:-2 -q:v 3 -y <out.jpg>` (`-ss` antes de `-i`, lendo só os ranges necessários); `remuxFaststart(inputUrl, outputPath, signal)` = `ffmpeg -i <url> -map 0:v:0 -map 0:a:0? -c copy -movflags +faststart -f mp4 -y <out.mp4>` — saída em arquivo local, não pipe (per `phase-03-videos/TD-06` revisão MD-1).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `parseProbeOutput` | Unit: vídeo com áudio, sem áudio, sem stream de vídeo, campos ausentes | `nestjs-project/src/ffmpeg/ffprobe-parser.spec.ts` |
| `runProcess` | Unit: exit 0, exit ≠ 0 com stderr, abort mata o processo (com `node -e` como comando) | `nestjs-project/src/ffmpeg/process-runner.spec.ts` |
| `FfmpegService` | Integration (ffmpeg real + MinIO real): fixture H.264/AAC de 3 s gerado com `lavfi` no `beforeAll`, lido por URL pré-assinada interna | `nestjs-project/src/ffmpeg/ffmpeg.service.integration-spec.ts` |

**Dependencies:** SI-03.2 — `ffmpeg` na imagem; SI-03.3 — URL pré-assinada interna para a integração

**Acceptance criteria:**

- `probe` sobre o fixture (`320x240`, 3 s, `h264` + `aac`) devolve `video_codec = 'h264'`, `audio_codec = 'aac'`, `width = 320`, `height = 240` e `duration_seconds` entre 2.9 e 3.1.
- `probe` sobre um objeto que não é vídeo rejeita com `ProcessFailedError` ou `ProbeParseError`.
- `extractThumbnail` gera um arquivo JPEG não vazio no caminho pedido.
- `remuxFaststart` gera um MP4 cujo átomo `moov` vem antes do `mdat`.
- Abortar o `signal` durante um `remuxFaststart` encerra o processo `ffmpeg` e rejeita com `AbortError` em menos de 2 s.

---

### SI-03.9 — Política de processamento do vídeo (VideoProcessingService)

**Description:** Implementa o processamento de um vídeo em `processando`: confere o tamanho real, extrai duração e metadados, decide entre remux faststart e servir o original, gera a thumbnail a partir de um frame e grava tudo com `status = 'pronto'` — de forma idempotente, para tolerar retries e duplicatas.

**Technical actions:**

1. Criar `src/video-processing/playback-policy.ts` — `isPlaybackCompatible(probe)` = `video_codec === 'h264'` e `audio_codec` em `{'aac', 'mp3', null}` (codecs que tocam em navegador dentro de MP4; parâmetro do build para "codec compatível" do `phase-03-videos/TD-07`) e `thumbnailOffsetSeconds(duration)` = `min(1, duration / 2)` — e `src/video-processing/video-processing.failure.ts` (`VideoProcessingFailure` com `reason` ∈ `SIZE_EXCEEDED | PROBE_FAILED` e `recoverable: false`).
2. Criar `src/video-processing/scratch-directory.ts` — `create(videoId, attemptsMade)` → `<VIDEO_SCRATCH_DIR>/<videoId>-<attemptsMade>`, `remove(path)` (`rm -rf`) e `removeAll()` (limpeza do boot) (per `phase-03-videos/TD-06` revisão MD-1).
3. Criar `src/video-processing/video-processing.service.ts` — `process(videoId, attemptsMade, signal)`: carrega o vídeo e retorna sem efeito se não está em `processando` (idempotência, per `phase-03-videos/TD-08`); cria a pasta de scratch e a remove num `finally`; `headObject` → acima de `10737418240` lança `SIZE_EXCEEDED`; `inputUrl = StorageService.presignInternalGet(original_key)` (per `phase-03-videos/TD-12` revisão IC-1); `FfmpegService.probe` — falha vira `PROBE_FAILED` (per `phase-03-videos/TD-07`).
4. No mesmo `process`: se compatível, `remuxFaststart` para `<scratch>/playback.mp4` e `StorageService.uploadFile('videos/{id}/playback.mp4', …, 'video/mp4', signal)` → `playback_key`, `playback_compatible = true`, `mime_type = 'video/mp4'`; senão `playback_key = null`, `playback_compatible = false`, `mime_type` = `ContentType` do original; `extractThumbnail` → `putObject('videos/{id}/thumbnail.jpg', …, 'image/jpeg')`; grava os metadados de `### Data Model → Video` e `status = 'pronto'` num único `UPDATE … WHERE id = :id AND status = 'processando'` (per `phase-03-videos/TD-06`, `phase-03-videos/TD-07`).
5. Criar `src/video-processing/video-processing.module.ts` (`VideoProcessingModule`: `TypeOrmModule.forFeature([Video])`, `StorageModule`, `FfmpegModule`; exporta `VideoProcessingService` e `ScratchDirectory`) — importado **só** pelo `WorkerModule` (per `phase-03-videos/TD-05`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `isPlaybackCompatible` / `thumbnailOffsetSeconds` | Unit: combinações de codecs, vídeo curto | `nestjs-project/src/video-processing/playback-policy.spec.ts` |
| `VideoProcessingService` | Unit: ramos (status ≠ processando, `SIZE_EXCEEDED`, `PROBE_FAILED`, compatível × incompatível, scratch removido em sucesso e falha) com deps mockadas | `nestjs-project/src/video-processing/video-processing.service.spec.ts` |
| `VideoProcessingService` | Integration (Postgres + MinIO + ffmpeg reais): fixture H.264/AAC → `pronto` com `playback.mp4` e thumbnail; fixture VP9/Opus em WebM → `pronto` com `playback_compatible = false`; arquivo de texto → `PROBE_FAILED` | `nestjs-project/src/video-processing/video-processing.service.integration-spec.ts` |
| `ScratchDirectory` | Integration (filesystem): create/remove/removeAll | `nestjs-project/src/video-processing/scratch-directory.integration-spec.ts` |
| `VideoProcessingModule` | Unit: compilation test | `nestjs-project/src/video-processing/video-processing.module.spec.ts` |

**Dependencies:** SI-03.8 — `FfmpegService`; SI-03.3 — `StorageService`; SI-03.4 — entidade `Video`

**Acceptance criteria:**

- Processar um vídeo `processando` com o fixture H.264/AAC grava `status = 'pronto'`, `duration_seconds`, `width`, `height`, `video_codec = 'h264'`, `audio_codec = 'aac'`, `container_format`, `bitrate`, `mime_type = 'video/mp4'` e `playback_compatible = true`, e o bucket passa a ter `videos/{id}/playback.mp4` e `videos/{id}/thumbnail.jpg`.
- Processar o fixture VP9/Opus grava `status = 'pronto'`, `playback_compatible = false` e `playback_key = null`, e o bucket tem a thumbnail mas não `playback.mp4`.
- Processar um objeto que não é vídeo rejeita com `VideoProcessingFailure` de `reason = 'PROBE_FAILED'` e não altera o status do vídeo (a gravação de `erro` é do consumer).
- Processar um vídeo em `pronto` ou `rascunho` não altera banco nem bucket.
- Depois de cada processamento, com sucesso ou falha, a pasta `<VIDEO_SCRATCH_DIR>/<videoId>-<attemptsMade>` não existe.

---

### SI-03.10 — Worker de processamento (consumer, entrypoint e container)

**Description:** Coloca o processamento em segundo plano no ar: consumer BullMQ com timeout de 2 horas e gravação de `erro` na falha final, `WorkerModule` com entrypoint sem HTTP e o serviço `video-worker` no Compose com o volume de scratch exclusivo.

**Technical actions:**

1. Criar `src/video-processing/video-processing.consumer.ts` (`@Processor(VIDEO_PROCESSING_QUEUE, { concurrency: 1 })`, extends `WorkerHost`): `process(job)` cria um `AbortController` com `setTimeout(VIDEO_PROCESSING_TIMEOUT_MS)`, chama `VideoProcessingService.process(job.data.videoId, job.attemptsMade, signal)`, converte `AbortError` em `UnrecoverableError('PROCESSING_TIMEOUT')` e `VideoProcessingFailure` em `UnrecoverableError(reason)`, e limpa o timer num `finally` (per `phase-03-videos/TD-04`, `phase-03-videos/TD-08`; timeout de 2 h fixado no validate).
2. No mesmo consumer, `@OnWorkerEvent('failed')` chama `VideoProcessingService.markFailed(videoId, reason)` — `UPDATE videos SET status = 'erro', failure_reason = :reason WHERE id = :id AND status = 'processando'` — quando o erro é `UnrecoverableError` (reason = mensagem) ou `job.attemptsMade >= job.opts.attempts` (`RETRIES_EXHAUSTED`); falhas intermediárias não mudam o status (per `phase-03-videos/TD-08`, `phase-03-videos/TD-09`).
3. Extrair de `AppModule` o `ConfigModule.forRoot(...)` para `src/config/root-config.module.ts` (`RootConfigModule`) e o `TypeOrmModule.forRootAsync(...)` para `src/database/database.module.ts` (`DatabaseModule`), reusados por `AppModule` e pelo worker sem duplicar parâmetros de conexão (inherited convention: um único `databaseConfig`).
4. Criar `src/worker/worker.module.ts` (`RootConfigModule`, `DatabaseModule`, `QueueModule`, `VideoQueueModule`, `VideoProcessingModule`, provider `VideoProcessingConsumer`; `onApplicationBootstrap` chama `ScratchDirectory.removeAll()`) e `src/worker.ts` (`NestFactory.createApplicationContext(WorkerModule)` + `enableShutdownHooks()`); scripts `start:worker` (`node dist/worker`) e `start:worker:dev` (`nest start --watch --entryFile worker`) (per `phase-03-videos/TD-05`).
5. Adicionar o serviço `video-worker` ao `compose.yaml` (mesmo `build` do `nestjs-api`, `command: npm run start:worker:dev`, volume do código + volume nomeado `video-scratch` montado em `/var/tmp/streamtube`, `depends_on` `db`, `minio` e `valkey`) e declarar `video-scratch` em `volumes` (per `phase-03-videos/TD-05`, `phase-03-videos/TD-06` revisão MD-1).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoProcessingConsumer` | Unit: timeout → `UnrecoverableError('PROCESSING_TIMEOUT')`, mapeamento de `VideoProcessingFailure`, regra de `markFailed` por tentativa | `nestjs-project/src/video-processing/video-processing.consumer.spec.ts` |
| `VideoProcessingConsumer` + `markFailed` | Integration (Valkey + Postgres + MinIO reais, `QUEUE_PREFIX` exclusivo): job sobre objeto inválido termina em `erro`/`PROBE_FAILED` sem retry | `nestjs-project/src/video-processing/video-processing.consumer.integration-spec.ts` |
| `WorkerModule` | Unit: compilation test (sem controllers, com o consumer) | `nestjs-project/src/worker/worker.module.spec.ts` |

**Dependencies:** SI-03.9 — `VideoProcessingService`; SI-03.5 — `QueueModule` e `VideoQueueModule`

**Acceptance criteria:**

- Um job de `video-processing` para um vídeo cujo original não é vídeo termina com o vídeo em `erro`, `failure_reason = 'PROBE_FAILED'` e o job em `failed` com `attemptsMade = 1`.
- Um job cujo processamento passa do timeout configurado termina com o vídeo em `erro` e `failure_reason = 'PROCESSING_TIMEOUT'`, sem novas tentativas.
- Um erro transitório na primeira tentativa não muda o status do vídeo (continua `processando`); se persistir até a última tentativa, o vídeo vai para `erro` com `failure_reason = 'RETRIES_EXHAUSTED'`.
- `docker compose up -d video-worker` deixa o serviço em execução, os logs mostram o worker conectado à fila `video-processing` e `docker compose exec video-worker ls /var/tmp/streamtube` funciona.
- Pastas deixadas em `/var/tmp/streamtube` antes do boot não existem depois que o worker sobe.
- O processo da API não consome jobs: com só o `nestjs-api` no ar, um job enfileirado permanece em `waiting`.

---

### SI-03.11 — Varredura periódica (uploads parados e processamento travado)

**Description:** Implementa o sweeper que roda a cada 15 minutos pelo job scheduler do BullMQ: aborta uploads multipart em rascunho parados há mais de 24 h e re-enfileira vídeos em `processando` parados há mais do que o timeout de processamento, fechando o gap de dual-write do enqueue.

**Technical actions:**

1. Criar `src/video-processing/video-sweeper.service.ts` — `abortStaleUploads(now)`: `StorageService.listMultipartUploads('videos/')`, `abortMultipartUpload` em cada upload com `initiated < now - VIDEO_STALE_UPLOAD_HOURS`, e remoção dos vídeos `rascunho` cujo `upload_id` foi abortado ou cujo `upload_id` não está mais listado e `created_at < now - VIDEO_STALE_UPLOAD_HOURS` (per `phase-03-videos/TD-03`; corte de 24 h fixado no validate).
2. No mesmo serviço, `requeueStuckProcessing(now)`: vídeos com `status = 'processando'` e `processing_started_at < now - VIDEO_PROCESSING_TIMEOUT_MS` → `VideoProcessingQueue.requeue(id)`; quando devolve `true`, grava `processing_started_at = now`; e `sweep(now)` executa as duas varreduras e registra em log as contagens (per `phase-03-videos/TD-08`).
3. Criar `src/video-processing/video-maintenance.consumer.ts` (`@Processor(VIDEO_MAINTENANCE_QUEUE)`, extends `WorkerHost`) que chama `VideoSweeperService.sweep(new Date())` para jobs `sweep-videos`.
4. Criar `src/video-processing/video-sweeper.scheduler.ts` — no `onApplicationBootstrap`, `maintenanceQueue.upsertJobScheduler(VIDEO_SWEEPER_SCHEDULER_ID, { every: VIDEO_SWEEP_INTERVAL_MS }, { name: SWEEP_VIDEOS_JOB, data: {}, opts: { removeOnComplete: true, removeOnFail: 100 } })` (idempotente a cada boot; 15 min = `900000` ms) (per `phase-03-videos/TD-03`, `phase-03-videos/TD-04`).
5. Registrar `VideoSweeperService` e `VideoSweeperScheduler` em `VideoProcessingModule` (que passa a importar `VideoQueueModule`) e `VideoMaintenanceConsumer` no `WorkerModule`.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoSweeperService` | Unit: cálculo dos cortes (24 h, timeout), `requeue` `false` não atualiza `processing_started_at` | `nestjs-project/src/video-processing/video-sweeper.service.spec.ts` |
| `VideoSweeperService` | Integration (Postgres + MinIO + Valkey reais, `now` injetado no futuro para envelhecer uploads): aborta e remove rascunhos parados, re-enfileira `processando` travado, ignora recentes | `nestjs-project/src/video-processing/video-sweeper.service.integration-spec.ts` |
| `VideoSweeperScheduler` | Integration (Valkey real): upsert idempotente com `every = 900000` | `nestjs-project/src/video-processing/video-sweeper.scheduler.integration-spec.ts` |

**Dependencies:** SI-03.10 — `WorkerModule` e consumer de processamento; SI-03.5 — `VideoProcessingQueue.requeue`

**Acceptance criteria:**

- `sweep(now + 25h)` aborta o multipart de um rascunho criado agora, o rascunho deixa de existir no banco e o multipart deixa de ser listado no storage.
- `sweep(now + 23h)` não mexe no mesmo rascunho nem no multipart.
- Um multipart em `videos/` sem linha no banco e iniciado há mais de 24 h é abortado.
- `sweep(now + 2h + 1min)` sobre um vídeo `processando` sem job na fila cria um job `video-processing` com `id` igual ao do vídeo e atualiza `processing_started_at`.
- Um vídeo `processando` cujo job está `active` não é re-enfileirado e mantém `processing_started_at`.
- Subir o worker duas vezes deixa um único job scheduler `video-sweeper` na fila `video-maintenance`, com intervalo de `900000` ms.

---

### SI-03.12 — Entrega de mídia: streaming, download e thumbnail

**Route:** GET /videos/:slug/stream, GET /videos/:slug/download, GET /videos/:slug/thumbnail
**Test Specs:** see `nestjs-project/specs/videos-media.plan.md`
**Authorization:** Authenticated; só o dono do canal (não-dono → 404)

**Description:** Entrega o vídeo pronto para reprodução via streaming (Range/206 atendido pelo storage), para download do original e a thumbnail, redirecionando para URLs pré-assinadas de curta duração do bucket privado, com a API mantendo a autorização.

**Technical actions:**

1. Criar `src/videos/content-disposition.util.ts` — `attachmentDisposition(filename)`: `attachment; filename="<ascii sanitizado>"; filename*=UTF-8''<percent-encoded>` (remove `"`, `\`, CR/LF).
2. Criar `src/videos/video-media.service.ts` (`VideoMediaService`): `getStreamUrl(userId, slug)` (objeto = `playback_key ?? original_key`, `responseContentType = mime_type`), `getDownloadUrl(userId, slug)` (`original_key` + `attachmentDisposition(original_filename)`) e `getThumbnailUrl(userId, slug)` (`thumbnail_key`, `image/jpeg`; sem thumbnail → `VIDEO_NOT_FOUND`) — todos via `VideosService.findBySlugForOwner`, `VIDEO_NOT_READY` se `status ≠ 'pronto'`, e `StorageService.presignPublicGet` (per `phase-03-videos/TD-07`, `phase-03-videos/TD-11`, `phase-03-videos/TD-12`).
3. Adicionar ao `VideosController` as três rotas `GET` de `### API Contracts` respondendo `302` com `Location` = URL pré-assinada (`@Redirect()` com `{ url, statusCode: 302 }`) e `@Header('Cache-Control', 'no-store')`; documentar com `@ApiOperation`/`@ApiResponse` (302, 401, 404, 409) e re-exportar `openapi.json` (inherited `openapi-docs-nestjs/TD-01`, `openapi-docs-nestjs/TD-02`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `attachmentDisposition` | Unit: ASCII, acentos, aspas e quebras de linha | `nestjs-project/src/videos/content-disposition.util.spec.ts` |
| `VideoMediaService` | Unit: ramos (`playback_key` × original, não pronto, sem thumbnail, não-dono) com deps mockadas | `nestjs-project/src/videos/video-media.service.spec.ts` |
| `VideoMediaService` | Integration (Postgres + MinIO reais): URL de stream atende `Range` com 206; URL de download traz `Content-Disposition: attachment` | `nestjs-project/src/videos/video-media.service.integration-spec.ts` |

**Dependencies:** SI-03.7 — `VideosController` e `findBySlugForOwner`; SI-03.3 — `presignPublicGet`

**Acceptance criteria:**

- `GET /videos/:slug/stream` de um vídeo `pronto` do dono retorna `302` com `Location` no host do endpoint público do storage e `Cache-Control: no-store`; seguir o `Location` com `Range: bytes=0-1023` retorna `206` com 1024 bytes.
- `GET /videos/:slug/stream` de um vídeo com `playback_compatible = false` redireciona para o objeto original.
- `GET /videos/:slug/download` retorna `302`; seguir o `Location` retorna `200` com `Content-Disposition: attachment; filename="aula.mp4"` e o arquivo original completo.
- `GET /videos/:slug/thumbnail` retorna `302`; seguir o `Location` retorna `200` com `Content-Type: image/jpeg`.
- As três rotas retornam `409` com `error: "VIDEO_NOT_READY"` para um vídeo em `rascunho` ou `processando`, `404` com `error: "VIDEO_NOT_FOUND"` para outro usuário autenticado e `401` sem token.

---

### SI-03.13 — E2E do fluxo completo contra a infraestrutura do Compose

**Description:** Prova a fase de ponta a ponta contra Postgres, MinIO e Valkey reais com o worker rodando: upload multipart direto ao storage, processamento automático, metadados, thumbnail, streaming com Range e download — e o critério verificável de "sem impacto na performance": nenhum byte do vídeo passa pela API.

**Technical actions:**

1. Criar `test/setup-e2e-env.ts` e incluí-lo em `setupFiles` do `test/jest-e2e.json` depois de `dotenv/config`: `STORAGE_PUBLIC_ENDPOINT=http://minio:9000` (o teste roda dentro do container `nestjs-api`, onde `localhost:9000` não é o MinIO; a URL continua assinada para o host em que é usada), `QUEUE_PREFIX=streamtube-e2e` (o `video-worker` do Compose não consome os jobs do teste), `VIDEO_PART_SIZE_BYTES=5242880` (5 MiB, para o fixture ter ≥ 2 partes) e `VIDEO_SCRATCH_DIR=/tmp/streamtube-e2e` (per `phase-03-videos/TD-12`, `phase-03-videos/TD-15`).
2. Criar `test/support/video-fixture.ts` — gera com `ffmpeg -f lavfi` um MP4 H.264/AAC de ~12 MB (3 partes de 5 MiB) num diretório temporário — e `test/support/e2e-app.ts` — sobe a API (`AppModule` com os mesmos pipes/filtros do `main.ts`) e o worker em processo (`NestFactory.createApplicationContext(WorkerModule)`), cria e confirma um usuário e devolve o access token; `close()` encerra os dois.
3. Criar `test/videos-upload-flow.e2e-spec.ts`: `POST /videos` → `POST /videos/:id/part-urls` para cada parte → `PUT` de cada parte com `fetch` direto na URL do storage → `POST /videos/:id/upload/complete` → polling de `GET /videos/:slug` até `pronto` (limite 120 s) → `GET /videos/:slug/stream` com `Range` → `GET /videos/:slug/download` → `GET /videos/:slug/thumbnail` (per `phase-03-videos/TD-01`, `phase-03-videos/TD-11`, `phase-03-videos/TD-15`).
4. No mesmo spec, verificar o critério do `phase-03-videos/TD-01` revisão AMB-1: toda URL de parte tem a origem de `STORAGE_PUBLIC_ENDPOINT` (diferente da origem da API), nenhuma requisição enviada à API tem corpo acima de 1 KB, e o objeto `videos/{id}/original` no storage tem o tamanho do fixture.
5. Isolamento: `afterAll` remove os objetos `videos/` criados, faz `obliterate` das filas com o prefixo de teste, limpa as tabelas com `cleanAllTables` e fecha API e worker (sem handle aberto).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Fluxo upload → processamento → streaming/download | E2E (Postgres + MinIO + Valkey + ffmpeg reais, worker em processo) | `nestjs-project/test/videos-upload-flow.e2e-spec.ts` |

**Dependencies:** SI-03.11 — worker completo com sweeper; SI-03.12 — endpoints de mídia

**Acceptance criteria:**

- Depois do complete, `GET /videos/:slug` chega a `status: "pronto"` em até 120 s com `duration_seconds`, `width`, `height`, `video_codec: "h264"`, `audio_codec: "aac"`, `size_bytes` igual ao tamanho do fixture e `playback_compatible: true`.
- O `Location` de `GET /videos/:slug/stream`, pedido com `Range: bytes=0-1023`, responde `206` com 1024 bytes.
- O arquivo baixado por `GET /videos/:slug/download` tem os mesmos bytes do fixture enviado.
- `GET /videos/:slug/thumbnail` leva a um JPEG não vazio.
- Nenhuma requisição feita à API durante o fluxo tem corpo acima de 1 KB, e todas as URLs de parte apontam para o host do storage.
- Dois vídeos enviados no mesmo teste recebem `slug`s diferentes.
- `npm run test:e2e` termina sozinho, sem `--forceExit`.

---

### SI-03.14 — Documentação do ambiente de vídeo

**Description:** Atualiza a documentação de setup e troubleshooting para os novos serviços (MinIO, Valkey, `video-worker`) e alinha o guia de testes do backend à estratégia decidida de testar contra o storage real do Compose.

**Technical actions:**

1. Atualizar `nestjs-project/CLAUDE.md`: serviços `minio` (portas `9000`/`9001`), `valkey` (`6379`) e `video-worker`; verificações de prontidão (`docker compose exec valkey valkey-cli ping`, `curl -f http://localhost:9000/minio/health/ready`); `start:worker`/`start:worker:dev`; e a regra de que `STORAGE_PUBLIC_ENDPOINT` é o único host não-Compose, usado só para assinar URLs do cliente (per `phase-03-videos/TD-12`).
2. Criar `docs/troubleshooting/videos.md` com: URL pré-assinada recusada por host diferente (SigV4 inclui o host), upload preso em `rascunho` (sweeper de 24 h), vídeo preso em `processando` (re-enfileiramento após 2 h), `erro` com cada `failure_reason`, e como inspecionar filas e o bucket.
3. Atualizar `.claude/skills/testing-guide-nestjs-project/references/external-systems.md` — seções "Object Storage" (MinIO real do Compose em vez de filesystem local) e "Message Queue" (BullMQ + Valkey, `QUEUE_PREFIX` exclusivo por suíte e `obliterate` no `afterAll`) (per `phase-03-videos/TD-15`).

**Tests:** _(empty — documentação; sem código executável)_

**Dependencies:** SI-03.13 — o fluxo documentado precisa estar provado de ponta a ponta

**Acceptance criteria:**

- Seguindo só o `nestjs-project/CLAUDE.md`, `docker compose up -d` seguido das verificações de prontidão documentadas confirma `db`, `minio`, `valkey` e `video-worker` prontos.
- `docs/troubleshooting/videos.md` cobre os cinco `failure_reason` de `### Error Catalog` e os dois casos de vídeo parado tratados pelo sweeper.
- O guia de testes do backend não recomenda mais filesystem local para storage.

---

## Technical Specifications

### Data Model

#### Video

Tabela `videos` (entidade `Video`, `src/videos/entities/video.entity.ts`). Criada pela migration `CreateVideos` (SI-03.4).

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK, generated |
| channel_id | uuid | not null, FK → `channels.id` `ON DELETE CASCADE` — dono do vídeo (per `phase-03-videos/TD-11`) |
| slug | varchar(11) | unique, not null — código aleatório de 11 caracteres URL-safe (`[A-Za-z0-9_-]`), gerado na criação do rascunho; colisão (`23505`) refaz o código (per `phase-03-videos/TD-10`) |
| status | enum `videos_status_enum` (`rascunho`, `processando`, `pronto`, `erro`) | not null, default `rascunho` (per `phase-03-videos/TD-09`) |
| original_filename | varchar(255) | not null — nome do arquivo informado no início do upload; usado no `Content-Disposition` do download (per `phase-03-videos/TD-11`) |
| declared_size_bytes | bigint | not null, `CHECK (declared_size_bytes > 0 AND declared_size_bytes <= 10737418240)` — tamanho declarado no início; fixa o número de partes (per `phase-03-videos/TD-02`) |
| upload_id | varchar(1024) | nullable — `UploadId` do multipart em curso; `null` depois do complete ou do abort (per `phase-03-videos/TD-01`) |
| original_key | varchar(255) | not null — chave do objeto original no bucket: `videos/{id}/original` |
| playback_key | varchar(255) | nullable — rendição remux faststart `videos/{id}/playback.mp4`; `null` quando o original é servido (per `phase-03-videos/TD-07`) |
| thumbnail_key | varchar(255) | nullable — `videos/{id}/thumbnail.jpg` (per `phase-03-videos/TD-06`) |
| duration_seconds | double precision | nullable — preenchido no processamento (per `phase-03-videos/TD-07`) |
| width | integer | nullable (per `phase-03-videos/TD-07`) |
| height | integer | nullable (per `phase-03-videos/TD-07`) |
| video_codec | varchar(32) | nullable (per `phase-03-videos/TD-07`) |
| audio_codec | varchar(32) | nullable — `null` também quando o arquivo não tem áudio (per `phase-03-videos/TD-07`) |
| container_format | varchar(64) | nullable (per `phase-03-videos/TD-07`) |
| bitrate | integer | nullable — bits/s (per `phase-03-videos/TD-07`) |
| size_bytes | bigint | nullable — tamanho real lido do storage (`HeadObject.ContentLength`) (per `phase-03-videos/TD-02`, `phase-03-videos/TD-07`) |
| mime_type | varchar(100) | nullable (per `phase-03-videos/TD-07`) |
| playback_compatible | boolean | nullable — `true` quando a rendição faststart foi gerada; `false` quando o original é servido sem remux (per `phase-03-videos/TD-07`) |
| failure_reason | varchar(255) | nullable — motivo do `erro` (ex.: `PROBE_FAILED`, `SIZE_EXCEEDED`, `PROCESSING_TIMEOUT`, `RETRIES_EXHAUSTED`) |
| processing_started_at | timestamptz | nullable — instante da última entrada em `processando`; base do re-enfileiramento pelo sweeper (per `phase-03-videos/TD-03`, `phase-03-videos/TD-08`) |
| created_at | timestamptz | default now() |
| updated_at | timestamptz | default now(), atualizado a cada save |

**Relations:** `Channel` has many `Video` (one-to-many; `Video.channel` com `@JoinColumn({ name: 'channel_id' })`). A entidade `Channel` não ganha a propriedade inversa nesta fase (evita tocar no módulo `channels` além do necessário).
**Indexes:** unique em `slug`; índice em `channel_id`; índice em `(status, processing_started_at)` para a varredura do sweeper; índice parcial em `created_at` `WHERE upload_id IS NOT NULL` para a varredura de uploads parados.
**Colunas `bigint`:** mapeadas para `number` com um `ValueTransformer` (o driver `pg` devolve `string`); 10737418240 cabe com folga em `Number.MAX_SAFE_INTEGER`.
**Fora desta fase:** título, descrição, visibilidade e publicação pertencem à Fase 04 (per `phase-03-videos/TD-09` — publicação é ortogonal ao status).

#### Chaves e parâmetros de storage (não persistidos)

| Parâmetro | Valor | Origem |
|-----------|-------|--------|
| Bucket | `STORAGE_BUCKET` (default `streamtube-videos`), privado | `phase-03-videos/TD-11`, `phase-03-videos/TD-14` |
| Tamanho de parte | 64 MiB fixo (`67108864`); 10GB (`10737418240`) = 160 partes, longe do limite de 10000 do S3 | `phase-03-videos/TD-02` (parâmetro fixado no validate) |
| Número de partes | `ceil(declared_size_bytes / 67108864)`; a última parte mede `declared_size_bytes - (part_count - 1) * 67108864` | `phase-03-videos/TD-02` |
| Tamanho máximo | `10737418240` bytes (10GB) | capability "até 10GB" |

### API Contracts

Todas as rotas abaixo ficam em `VideosController` (`@Controller('videos')`), protegidas pelo `JwtAuthGuard` global (`APP_GUARD`, inherited `phase-02-auth/TD-02`) com `Authorization: Bearer <access_token>`. Erros usam o envelope `{ statusCode, error, message }` (inherited `phase-02-auth/TD-07`). Rotas de upload identificam o vídeo por `:id` (uuid, `ParseUUIDPipe`); rotas de leitura e mídia usam `:slug` (a URL única, per `phase-03-videos/TD-10`). Nenhuma rota recebe bytes do vídeo: a API só faz init, assinatura de partes, complete e abort (per `phase-03-videos/TD-01`, revisão AMB-1).

#### POST /videos (SI-03.7)

Inicia o upload: pré-cadastra o vídeo como rascunho e abre o multipart no storage (per `phase-03-videos/TD-01`, `phase-03-videos/TD-03`, `phase-03-videos/TD-09`).

**Request headers:**
- Authorization: Bearer `<access_token>`
- Content-Type: application/json

**Request body:**
- filename: string, required — 1..255 caracteres
- size_bytes: integer, required — `>= 1` e `<= 10737418240`
- mime_type: string, required — deve começar com `video/` (ex.: `video/mp4`)

**Response 201:**
- id: string (uuid)
- slug: string — 11 caracteres
- status: `"rascunho"`
- part_size: integer — `67108864`
- part_count: integer — `ceil(size_bytes / part_size)`

**Error responses:**
- 400 VALIDATION_ERROR: corpo inválido (`size_bytes` acima de 10737418240, `mime_type` fora de `video/*`, `filename` vazio)
- 401 Unauthorized: sem token ou token inválido
- 404 CHANNEL_NOT_FOUND: o usuário autenticado não tem canal

---

#### POST /videos/:id/part-urls (SI-03.7)

Assina a URL de upload de uma parte, com `Content-Length` fixo na assinatura (per `phase-03-videos/TD-02`), usando o presigner **público** (per `phase-03-videos/TD-12`).

**Request headers:**
- Authorization: Bearer `<access_token>`
- Content-Type: application/json

**Request body:**
- part_number: integer, required — `>= 1`

**Response 201:**
- part_number: integer
- url: string — URL pré-assinada `PUT` de `UploadPartCommand`, host do endpoint público do storage
- content_length: integer — tamanho exato que a parte deve ter (`67108864`, ou o resto na última parte)
- expires_in: integer — segundos (`STORAGE_PUBLIC_URL_TTL_SECONDS`, default `900`)

**Error responses:**
- 400 VALIDATION_ERROR: `part_number` ausente, não inteiro ou `< 1`
- 400 INVALID_PART_NUMBER: `part_number` maior que o `part_count` do vídeo
- 404 VIDEO_NOT_FOUND: vídeo inexistente ou de outro canal
- 409 INVALID_VIDEO_STATE: vídeo fora de `rascunho` ou sem `upload_id`

---

#### POST /videos/:id/upload/complete (SI-03.7)

Fecha o multipart, confere o tamanho real e envia o vídeo para processamento (per `phase-03-videos/TD-01`, `phase-03-videos/TD-02`, `phase-03-videos/TD-03`, `phase-03-videos/TD-08`). A API lista as partes no storage (`ListPartsCommand`) para montar o `CompleteMultipartUploadCommand` — o cliente não envia ETags.

**Request headers:**
- Authorization: Bearer `<access_token>`

**Request body:** vazio.

**Response 200:**
- id: string (uuid)
- slug: string
- status: `"processando"`

**Error responses:**
- 404 VIDEO_NOT_FOUND: vídeo inexistente ou de outro canal
- 409 INVALID_VIDEO_STATE: vídeo fora de `rascunho` ou sem `upload_id`
- 409 UPLOAD_INCOMPLETE: o storage não tem as `part_count` partes, ou alguma parte tem tamanho diferente do assinado; o multipart continua aberto e o cliente pode reenviar as partes e repetir o complete
- 422 UPLOAD_SIZE_MISMATCH: depois do complete, `HeadObject.ContentLength` difere de `declared_size_bytes`; o objeto é apagado e o vídeo vai para `erro` com `failure_reason = 'SIZE_MISMATCH'`

---

#### DELETE /videos/:id/upload (SI-03.7)

Cancela o upload: aborta o multipart e remove o rascunho (per `phase-03-videos/TD-01`).

**Request headers:**
- Authorization: Bearer `<access_token>`

**Response 204:** No content.

**Error responses:**
- 404 VIDEO_NOT_FOUND: vídeo inexistente ou de outro canal
- 409 INVALID_VIDEO_STATE: vídeo fora de `rascunho` ou sem `upload_id`

---

#### GET /videos/:slug (SI-03.7)

Lê o estado e os metadados do vídeo (dono apenas, per `phase-03-videos/TD-11` revisão AMB-2).

**Request headers:**
- Authorization: Bearer `<access_token>`

**Response 200:**
- id: string (uuid)
- slug: string
- status: `"rascunho" | "processando" | "pronto" | "erro"`
- original_filename: string
- size_bytes: integer | null
- duration_seconds: number | null
- width: integer | null
- height: integer | null
- video_codec: string | null
- audio_codec: string | null
- container_format: string | null
- bitrate: integer | null
- mime_type: string | null
- playback_compatible: boolean | null
- failure_reason: string | null
- created_at: string (ISO-8601)
- updated_at: string (ISO-8601)

**Error responses:**
- 400 VALIDATION_ERROR: `slug` fora do padrão `^[A-Za-z0-9_-]{11}$`
- 404 VIDEO_NOT_FOUND: vídeo inexistente ou de outro canal

---

#### GET /videos/:slug/stream (SI-03.12)

Streaming: redireciona para uma URL pré-assinada `GET` de curta duração; o storage atende `Range` com `206` (per `phase-03-videos/TD-11`). Objeto servido: `playback_key` quando existe, senão `original_key` (per `phase-03-videos/TD-07`).

**Request headers:**
- Authorization: Bearer `<access_token>`

**Response 302:**
- Header `Location`: URL pré-assinada `GetObjectCommand` (presigner público, TTL `STORAGE_PUBLIC_URL_TTL_SECONDS`), com `ResponseContentType` igual ao `mime_type` do objeto servido
- Header `Cache-Control: no-store`

**Error responses:**
- 404 VIDEO_NOT_FOUND: vídeo inexistente ou de outro canal
- 409 VIDEO_NOT_READY: status diferente de `pronto`

---

#### GET /videos/:slug/download (SI-03.12)

Download do arquivo original (per `phase-03-videos/TD-07`, `phase-03-videos/TD-11`).

**Request headers:**
- Authorization: Bearer `<access_token>`

**Response 302:**
- Header `Location`: URL pré-assinada `GetObjectCommand` sobre `original_key` com `ResponseContentDisposition: attachment; filename="<original_filename>"` (nome sanitizado; `filename*=UTF-8''…` para caracteres fora de ASCII)
- Header `Cache-Control: no-store`

**Error responses:**
- 404 VIDEO_NOT_FOUND: vídeo inexistente ou de outro canal
- 409 VIDEO_NOT_READY: status diferente de `pronto`

---

#### GET /videos/:slug/thumbnail (SI-03.12)

Thumbnail gerada no processamento (per `phase-03-videos/TD-06`, `phase-03-videos/TD-11`).

**Request headers:**
- Authorization: Bearer `<access_token>`

**Response 302:**
- Header `Location`: URL pré-assinada `GetObjectCommand` sobre `thumbnail_key` com `ResponseContentType: image/jpeg`
- Header `Cache-Control: no-store`

**Error responses:**
- 404 VIDEO_NOT_FOUND: vídeo inexistente, de outro canal, ou sem `thumbnail_key`
- 409 VIDEO_NOT_READY: status diferente de `pronto`

---

#### Validation Rules — videos

- `filename`: required, string, 1..255 caracteres
- `size_bytes`: required, inteiro, `1..10737418240`
- `mime_type`: required, string, prefixo `video/`
- `part_number`: required, inteiro, `>= 1`; o limite superior (`part_count`) é regra de domínio (`INVALID_PART_NUMBER`)
- `:id`: uuid (`ParseUUIDPipe` → 400 `VALIDATION_ERROR`)
- `:slug`: `^[A-Za-z0-9_-]{11}$`
- Todas as rotas são documentadas com `@ApiOperation`, `@ApiResponse` por status, `@ApiBearerAuth` e o envelope de erro (inherited `openapi-docs-nestjs/TD-01`), e o `openapi.json` é re-exportado (inherited `openapi-docs-nestjs/TD-02`).

### Authorization Matrix

Nesta fase, streaming, download e thumbnail exigem autenticação e só o dono do canal acessa; qualquer outro usuário autenticado recebe `404 VIDEO_NOT_FOUND`, nunca `403`, para não revelar a existência do vídeo (per `phase-03-videos/TD-11` revisão AMB-2 — sobrepõe, na Fase 03, a âncora de acesso anônimo; a Fase 04 abre o acesso conforme a visibilidade). "Owner" = usuário cujo `channels.user_id` é o `sub` do JWT e cujo canal é o `channel_id` do vídeo.

| Endpoint | Anonymous | Authenticated (não dono) | Owner |
|----------|-----------|--------------------------|-------|
| POST /videos | ✗ (401) | ✓ (cria no próprio canal) | ✓ |
| POST /videos/:id/part-urls | ✗ (401) | ✗ (404) | ✓ |
| POST /videos/:id/upload/complete | ✗ (401) | ✗ (404) | ✓ |
| DELETE /videos/:id/upload | ✗ (401) | ✗ (404) | ✓ |
| GET /videos/:slug | ✗ (401) | ✗ (404) | ✓ |
| GET /videos/:slug/stream | ✗ (401) | ✗ (404) | ✓ |
| GET /videos/:slug/download | ✗ (401) | ✗ (404) | ✓ |
| GET /videos/:slug/thumbnail | ✗ (401) | ✗ (404) | ✓ |

URLs pré-assinadas entregues ao cliente valem só no endpoint público do storage e expiram em `STORAGE_PUBLIC_URL_TTL_SECONDS`; URLs do presigner interno nunca saem do worker (per `phase-03-videos/TD-12` revisão IC-1). O bucket é privado — não há acesso anônimo direto ao storage (per `phase-03-videos/TD-11`).

### Error Catalog

Formato herdado (inherited `phase-02-auth/TD-07`): `{ statusCode, error, message }`, via `DomainException` + `DomainExceptionFilter`. Novas exceções ficam em `src/videos/videos.exceptions.ts` (estendem `DomainException`; o módulo `common` não ganha códigos de domínio de vídeo).

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| VIDEO_NOT_FOUND | 404 | Vídeo inexistente, de outro canal, ou thumbnail ausente |
| CHANNEL_NOT_FOUND | 404 | Usuário autenticado sem canal ao iniciar upload |
| INVALID_VIDEO_STATE | 409 | Assinar parte, completar ou abortar com o vídeo fora de `rascunho` ou sem `upload_id` |
| INVALID_PART_NUMBER | 400 | `part_number` maior que o `part_count` do vídeo |
| UPLOAD_INCOMPLETE | 409 | Complete com partes faltando ou de tamanho diferente do assinado |
| UPLOAD_SIZE_MISMATCH | 422 | Tamanho real do objeto (`HeadObject`) diferente de `declared_size_bytes` depois do complete |
| VIDEO_NOT_READY | 409 | Stream, download ou thumbnail com status diferente de `pronto` |
| VALIDATION_ERROR | 400 | Corpo, `:id` ou `:slug` inválidos (filtro existente `ValidationExceptionFilter`) |

**Motivos de `erro` no processamento** (gravados em `videos.failure_reason`, não expostos como HTTP):

| failure_reason | Origem |
|----------------|--------|
| SIZE_MISMATCH | Complete: tamanho real ≠ declarado (per `phase-03-videos/TD-02`) |
| PROBE_FAILED | `ffprobe` não lê o arquivo — `UnrecoverableError`, sem retry (per `phase-03-videos/TD-07`) |
| SIZE_EXCEEDED | Tamanho real > 10737418240 — `UnrecoverableError` (per `phase-03-videos/TD-07`) |
| PROCESSING_TIMEOUT | Job excedeu 2 horas — `UnrecoverableError` (parâmetro fixado no validate) |
| RETRIES_EXHAUSTED | Falha transitória depois da última tentativa (per `phase-03-videos/TD-08`) |

### Events/Messages

Broker: Valkey (`valkey/valkey:8-alpine`, serviço Compose `valkey`, porta `6379`) com BullMQ via `@nestjs/bullmq` — `BullModule.forRootAsync` com a chave `connection` (`host: 'valkey'`, nunca `localhost`) e `prefix` vindo de `QUEUE_PREFIX` (per `phase-03-videos/TD-04`). Produtores vivem no processo da API; consumidores (`@Processor`) são registrados **só** no `WorkerModule` (per `phase-03-videos/TD-05`).

#### video-processing / process-video

**Payload:**

```json
{ "videoId": "uuid" }
```

**Job options:** `jobId: videoId` (dedup — um job por vídeo), `attempts: 3`, `backoff: { type: 'exponential', delay: 10000 }`, `removeOnComplete: true`, `removeOnFail: 1000`.
**Producer:** `VideoProcessingQueue.enqueue(videoId)` chamado por `VideosService.completeUpload` **depois do commit** da transição `rascunho → processando` (per `phase-03-videos/TD-08`); também chamado pelo sweeper.
**Consumer:** `VideoProcessingConsumer` (`@Processor('video-processing', { concurrency: 1 })`, extends `WorkerHost`) → `VideoProcessingService.process(videoId, attemptsMade, signal)` (per `phase-03-videos/TD-06`, `phase-03-videos/TD-07`).
**Trigger:** complete do upload bem-sucedido; re-enfileiramento pelo sweeper.
**Timeout:** 2 horas (`VIDEO_PROCESSING_TIMEOUT_MS = 7200000`), menor que o TTL de 6 h do presigner interno (per `phase-03-videos/TD-12` revisão IC-1). Implementado com `AbortController` + `setTimeout` no consumer (BullMQ não tem opção de timeout de job); o `signal` é repassado ao `spawn` do FFmpeg e ao `Upload` de `@aws-sdk/lib-storage`; no abort o consumer lança `UnrecoverableError('PROCESSING_TIMEOUT')`.
**Falhas:** `UnrecoverableError` para `PROBE_FAILED`, `SIZE_EXCEEDED`, `PROCESSING_TIMEOUT` (vai direto para failed); demais erros são retentados. `@OnWorkerEvent('failed')` grava `status = 'erro'` + `failure_reason` quando o erro é irrecuperável ou `job.attemptsMade >= job.opts.attempts` (`RETRIES_EXHAUSTED`).
**Idempotência:** o worker ignora o job se o vídeo não está em `processando`; usa a pasta de scratch `<videoId>-<attemptsMade>` em `/var/tmp/streamtube` e a apaga num `finally`; reescreve as mesmas chaves (`playback.mp4`, `thumbnail.jpg`) a cada tentativa (per `phase-03-videos/TD-06` revisão MD-1, `phase-03-videos/TD-08`).
**Delivery semantics:** at-least-once (per `phase-03-videos/TD-08`) — duplicatas são inofensivas por `jobId = videoId` + worker idempotente; o gap de dual-write (commit sem enqueue) é fechado pelo sweeper.

#### video-maintenance / sweep-videos

**Payload:**

```json
{}
```

**Scheduler:** `queue.upsertJobScheduler('video-sweeper', { every: 900000 }, { name: 'sweep-videos', data: {}, opts: { removeOnComplete: true, removeOnFail: 100 } })`, chamado no bootstrap do worker (idempotente) — roda a cada 15 min (parâmetro fixado no validate; per `phase-03-videos/TD-03`).
**Producer:** job scheduler do BullMQ (registrado por `VideoSweeperScheduler` no `WorkerModule`).
**Consumer:** `VideoMaintenanceConsumer` (`@Processor('video-maintenance')`) → `VideoSweeperService.sweep(now)`.
**Trigger:** a cada 15 min.
**Efeitos:**
1. Aborta uploads multipart iniciados há mais de 24 h (`VIDEO_STALE_UPLOAD_HOURS = 24`): lista com `ListMultipartUploadsCommand` (prefixo `videos/`), chama `AbortMultipartUploadCommand` em cada um com `Initiated` anterior ao corte e remove os rascunhos cujo `upload_id` foi abortado — cobre também multiparts órfãos sem linha no banco (o MinIO não aborta multipart parado por regra de lifecycle, per `phase-03-videos/TD-03`).
2. Re-enfileira vídeos em `processando` com `processing_started_at` anterior a `now - VIDEO_PROCESSING_TIMEOUT_MS`: se o job `videoId` está `active`, não faz nada; se está `completed`/`failed` ou não existe, remove o job antigo (quando existe), atualiza `processing_started_at = now` e chama `enqueue(videoId)` (per `phase-03-videos/TD-08`).
**Delivery semantics:** best-effort periódico — uma execução perdida é coberta pela próxima.

---

## Dependency Map

```
SI-03.0 (root — linha de base verde; pré-requisito de todos)
├── SI-03.1 — depends on SI-03.0 (base verde antes de qualquer mudança)
│   └── SI-03.2 — depends on SI-03.1 (chaves MINIO_ROOT_*/STORAGE_* no .env)
│       ├── SI-03.3 — depends on SI-03.2 + SI-03.1 (MinIO no ar + storageConfig)
│       │   └── SI-03.8 — depends on SI-03.2 + SI-03.3 (ffmpeg na imagem + URL interna)
│       └── SI-03.5 — depends on SI-03.2 + SI-03.1 + SI-03.4 (Valkey + queueConfig + VideosModule)
└── SI-03.4 — depends on SI-03.0 (migração de teste repetível)

SI-03.6 — depends on SI-03.3 + SI-03.4 + SI-03.5 (storage, entidade e produtor)
└── SI-03.7 — depends on SI-03.6 (controller delega ao VideosService)
    └── SI-03.12 — depends on SI-03.7 + SI-03.3 (controller + presignPublicGet)

SI-03.9 — depends on SI-03.8 + SI-03.3 + SI-03.4 (ffmpeg, storage, entidade)
└── SI-03.10 — depends on SI-03.9 + SI-03.5 (consumer sobre o serviço + filas)
    └── SI-03.11 — depends on SI-03.10 + SI-03.5 (WorkerModule + requeue)

SI-03.13 — depends on SI-03.11 + SI-03.12 (worker completo + endpoints de mídia)
└── SI-03.14 — depends on SI-03.13 (documenta o fluxo provado)
```

---

## Deliverables

- [ ] SI-03.0 — Linha de base verde
- [ ] SI-03.1 — Infra: dependências e namespaces de configuração (storage, queue, video)
- [ ] SI-03.2 — Infra: MinIO, Valkey e FFmpeg no ambiente Compose
- [ ] SI-03.3 — StorageService (S3/MinIO) com presigners interno e público
- [ ] SI-03.4 — Entidade Video e migration
- [ ] SI-03.5 — Fila BullMQ e produtor de processamento
- [ ] SI-03.6 — Orquestração do upload no VideosService
- [ ] SI-03.7 — Endpoints de upload e leitura do vídeo
- [ ] SI-03.8 — Wrapper tipado de FFmpeg/ffprobe
- [ ] SI-03.9 — Política de processamento do vídeo (VideoProcessingService)
- [ ] SI-03.10 — Worker de processamento (consumer, entrypoint e container)
- [ ] SI-03.11 — Varredura periódica (uploads parados e processamento travado)
- [ ] SI-03.12 — Entrega de mídia: streaming, download e thumbnail
- [ ] SI-03.13 — E2E do fluxo completo contra a infraestrutura do Compose
- [ ] SI-03.14 — Documentação do ambiente de vídeo

**Full test suites:**

- [ ] Backend tests pass (`cd nestjs-project && docker compose exec nestjs-api npm test`) — unit + integration em série (`--runInBand`, SI-03.0), terminando sem `--forceExit`
- [ ] E2E tests pass (`cd nestjs-project && docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type/compilation checks pass (`cd nestjs-project && docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`cd nestjs-project && docker compose exec nestjs-api npm run lint`) — 0 errors, 0 warnings
- [ ] Project builds successfully (`cd nestjs-project && docker compose exec nestjs-api npm run build`) — gera `dist/main.js` e `dist/worker.js`
