---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.7
target_file: nestjs-project/test/videos.e2e-spec.ts
---

# Videos Upload & Read Endpoints Test Plan

## Application Overview

O `VideosController` (`@Controller('videos')`) expõe a orquestração do upload direto ao storage e a leitura do estado do vídeo: `POST /videos` pré-cadastra o rascunho e abre o multipart, `POST /videos/:id/part-urls` assina a URL de upload de uma parte no endpoint público do storage, `POST /videos/:id/upload/complete` fecha o multipart e envia o vídeo ao processamento, `DELETE /videos/:id/upload` cancela o upload e `GET /videos/:slug` devolve estado e metadados ao dono. Nenhuma rota recebe bytes do vídeo. Todas exigem `Authorization: Bearer <access_token>`; rotas com `:id`/`:slug` de outro canal respondem `404 VIDEO_NOT_FOUND`. Erros seguem o envelope `{ statusCode, error, message }`.

## Test Scenarios

### 1. POST /videos

**Setup:** `beforeAll` sobe `AppModule` via `Test.createTestingModule({ imports: [AppModule] }).compile()` e reproduz a config global do `main.ts` (`ValidationPipe` com `whitelist`/`forbidNonWhitelisted`/`transform`, `DomainExceptionFilter`, `ValidationExceptionFilter`), contra Postgres, MinIO e Valkey reais do Compose. Antes do compile, garantir `STORAGE_PUBLIC_ENDPOINT=http://minio:9000` (o teste roda dentro do container `nestjs-api`; a partir do SI-03.13 isso vem de `test/setup-e2e-env.ts`) e `VIDEO_PART_SIZE_BYTES` no default `67108864`. Cria e confirma dois usuários (dono e outro) com canal e obtém os access tokens. `beforeEach` limpa tabelas com `cleanAllTables(dataSource)`; `afterAll` aborta multiparts e remove objetos `videos/` criados, limpa as tabelas e chama `app.close()`.

#### 1.1. create-draft-returns-upload-session

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. POST /videos com token do dono e body `{ "filename": "aula.mp4", "size_bytes": 10737418240, "mime_type": "video/mp4" }`
    - expect: status 201
    - expect: body tem `id` (uuid), `slug` casando `^[A-Za-z0-9_-]{11}$`, `status: "rascunho"`, `part_size: 67108864` e `part_count: 160`
    - expect: existe linha em `videos` com esse `id`, `status = 'rascunho'` e `upload_id` preenchido

#### 1.2. create-draft-rejects-invalid-body-and-missing-token

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. POST /videos com token do dono e body `{ "filename": "aula.mp4", "size_bytes": 10737418241, "mime_type": "video/mp4" }`
    - expect: status 400 com `error: "VALIDATION_ERROR"`
  2. POST /videos com token do dono e body `{ "filename": "aula.mp4", "size_bytes": 1048576, "mime_type": "image/png" }`
    - expect: status 400 com `error: "VALIDATION_ERROR"`
  3. POST /videos sem header `Authorization` e body válido
    - expect: status 401
    - expect: nenhuma linha criada em `videos`

### 2. POST /videos/:id/part-urls

**Setup:** mesmo bootstrap do grupo 1; cada cenário cria o rascunho via `POST /videos` com token do dono antes dos passos.

#### 2.1. sign-part-returns-public-presigned-url

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. POST /videos com `{ "filename": "aula.mp4", "size_bytes": 10737418240, "mime_type": "video/mp4" }` (dono)
    - expect: status 201; guardar `id` e `part_count`
  2. POST /videos/:id/part-urls com token do dono e body `{ "part_number": 1 }`
    - expect: status 201
    - expect: body tem `part_number: 1`, `content_length: 67108864` e `expires_in: 900`
    - expect: a origem de `url` é igual à origem de `STORAGE_PUBLIC_ENDPOINT`
  3. POST /videos/:id/part-urls com token do dono e body `{ "part_number": <part_count + 1> }`
    - expect: status 400 com `error: "INVALID_PART_NUMBER"`

### 3. POST /videos/:id/upload/complete

**Setup:** mesmo bootstrap do grupo 1. Os cenários declaram um vídeo pequeno (`size_bytes: 1048576` → `part_count: 1`) para que a parte possa ser enviada com `fetch` `PUT` direto na URL pré-assinada, com corpo de exatamente `content_length` bytes.

#### 3.1. complete-upload-transitions-and-rejects-invalid-states

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. POST /videos com `{ "filename": "aula.mp4", "size_bytes": 1048576, "mime_type": "video/mp4" }` (dono) e, sem enviar nenhuma parte, POST /videos/:id/upload/complete com token do dono
    - expect: status 409 com `error: "UPLOAD_INCOMPLETE"`
    - expect: `GET /videos/:slug` continua com `status: "rascunho"`
  2. POST /videos/:id/part-urls com `{ "part_number": 1 }` e `PUT` de 1048576 bytes na `url` devolvida
    - expect: o `PUT` no storage responde 200
  3. POST /videos/:id/upload/complete com token do dono
    - expect: status 200 com `id`, `slug` e `status: "processando"`
  4. Repetir POST /videos/:id/upload/complete com token do dono
    - expect: status 409 com `error: "INVALID_VIDEO_STATE"`

### 4. DELETE /videos/:id/upload

**Setup:** mesmo bootstrap do grupo 1.

#### 4.1. abort-upload-removes-draft

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. POST /videos com `{ "filename": "aula.mp4", "size_bytes": 1048576, "mime_type": "video/mp4" }` (dono); guardar `id` e `slug`
    - expect: status 201
  2. DELETE /videos/:id/upload com token do dono
    - expect: status 204 sem corpo
  3. GET /videos/:slug com token do dono
    - expect: status 404 com `error: "VIDEO_NOT_FOUND"`

### 5. GET /videos/:slug

**Setup:** mesmo bootstrap do grupo 1.

#### 5.1. get-video-owner-only

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. POST /videos com `{ "filename": "aula.mp4", "size_bytes": 1048576, "mime_type": "video/mp4" }` (dono); guardar `slug`
    - expect: status 201
  2. GET /videos/:slug com token do dono
    - expect: status 200
    - expect: body tem `id`, `slug`, `status: "rascunho"`, `original_filename: "aula.mp4"` e as chaves de metadados `size_bytes`, `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec`, `container_format`, `bitrate`, `mime_type`, `playback_compatible`, `failure_reason`, `created_at`, `updated_at`
  3. GET /videos/:slug com token do outro usuário autenticado
    - expect: status 404 com `error: "VIDEO_NOT_FOUND"`

### 6. OpenAPI

**Setup:** bootstrap com `SWAGGER_ENABLED=true` e o Swagger montado como no `main.ts` (mesmo padrão de `test/swagger.e2e-spec.ts`).

#### 6.1. openapi-documents-video-routes

**Covers AC:** #7
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. GET /api/docs-json
    - expect: status 200
    - expect: `paths` contém `/videos` (post), `/videos/{id}/part-urls` (post), `/videos/{id}/upload/complete` (post), `/videos/{id}/upload` (delete) e `/videos/{slug}` (get)
    - expect: cada operação documenta suas respostas de erro (`400`/`401`/`404`/`409` conforme o contrato) com o envelope de erro
  2. Ler o arquivo `openapi.json` exportado na raiz do `nestjs-project`
    - expect: contém as mesmas cinco operações com as respostas de erro documentadas
