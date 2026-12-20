---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.12
target_file: nestjs-project/test/videos-media.e2e-spec.ts
---

# Video Media Endpoints Test Plan

## Application Overview

As rotas `GET /videos/:slug/stream`, `GET /videos/:slug/download` e `GET /videos/:slug/thumbnail` entregam a mídia de um vídeo `pronto` ao dono do canal respondendo `302` com `Location` = URL pré-assinada de curta duração no endpoint público do storage (bucket privado) e `Cache-Control: no-store`. O streaming serve `playback_key` quando existe, senão o original, e o storage atende `Range` com `206`; o download serve o original com `Content-Disposition: attachment`; a thumbnail é `image/jpeg`. Vídeo fora de `pronto` → `409 VIDEO_NOT_READY`; outro usuário → `404 VIDEO_NOT_FOUND`; sem token → `401`.

## Test Scenarios

### 1. GET /videos/:slug/stream

**Setup:** `beforeAll` sobe `AppModule` via `Test.createTestingModule({ imports: [AppModule] }).compile()` e reproduz a config global do `main.ts` (`ValidationPipe`, `DomainExceptionFilter`, `ValidationExceptionFilter`), contra Postgres e MinIO reais do Compose. Antes do compile, garantir `STORAGE_PUBLIC_ENDPOINT=http://minio:9000` (para seguir o `Location` de dentro do container `nestjs-api`; a partir do SI-03.13 isso vem de `test/setup-e2e-env.ts`). Cria e confirma dois usuários (dono e outro) com canal e obtém os access tokens. Os vídeos `pronto` são semeados sem worker: rascunho criado via `POST /videos`, objetos gravados com `StorageService.putObject` (`videos/{id}/original`, `videos/{id}/playback.mp4`, `videos/{id}/thumbnail.jpg` conforme o cenário) e a linha atualizada pelo repositório (`status = 'pronto'`, chaves, `mime_type`, `playback_compatible`, `original_filename = 'aula.mp4'`, `upload_id = null`). Requisições à API usam supertest com `.redirects(0)`; o `Location` é seguido com `fetch`. `beforeEach` limpa tabelas com `cleanAllTables(dataSource)`; `afterAll` remove os objetos `videos/` criados e chama `app.close()`.

#### 1.1. stream-redirects-to-playback-with-range-support

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. Semear vídeo `pronto` do dono com `playback_key = videos/{id}/playback.mp4` (objeto de ≥ 2048 bytes), `playback_compatible = true`, `mime_type = 'video/mp4'`
  2. GET /videos/:slug/stream com token do dono
    - expect: status 302
    - expect: header `Cache-Control: no-store`
    - expect: a origem do `Location` é igual à origem de `STORAGE_PUBLIC_ENDPOINT` e o path aponta para `videos/{id}/playback.mp4`
  3. `fetch` do `Location` com header `Range: bytes=0-1023`
    - expect: status 206 e corpo com exatamente 1024 bytes

#### 1.2. stream-incompatible-video-redirects-to-original

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. Semear vídeo `pronto` do dono com `playback_key = null`, `playback_compatible = false`, `mime_type = 'video/webm'` e objeto `videos/{id}/original`
  2. GET /videos/:slug/stream com token do dono
    - expect: status 302
    - expect: o path do `Location` aponta para `videos/{id}/original`
  3. `fetch` do `Location`
    - expect: status 200 e corpo igual ao objeto original semeado

### 2. GET /videos/:slug/download

**Setup:** mesmo bootstrap do grupo 1.

#### 2.1. download-redirects-with-attachment-disposition

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. Semear vídeo `pronto` do dono com `original_filename = 'aula.mp4'` e objeto `videos/{id}/original` de conteúdo conhecido
  2. GET /videos/:slug/download com token do dono
    - expect: status 302 com `Cache-Control: no-store`
  3. `fetch` do `Location`
    - expect: status 200
    - expect: header `Content-Disposition` começa com `attachment; filename="aula.mp4"`
    - expect: o corpo tem os mesmos bytes do objeto original semeado

### 3. GET /videos/:slug/thumbnail

**Setup:** mesmo bootstrap do grupo 1.

#### 3.1. thumbnail-redirects-to-jpeg

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. Semear vídeo `pronto` do dono com `thumbnail_key = videos/{id}/thumbnail.jpg` (JPEG não vazio)
  2. GET /videos/:slug/thumbnail com token do dono
    - expect: status 302 com `Cache-Control: no-store`
  3. `fetch` do `Location`
    - expect: status 200 com header `Content-Type: image/jpeg` e corpo não vazio

### 4. Erros comuns às rotas de mídia

**Setup:** mesmo bootstrap do grupo 1.

#### 4.1. media-routes-reject-not-ready-foreign-and-anonymous

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-20T16:27:41-03:00

**Steps:**
  1. Criar via `POST /videos` um vídeo do dono (fica em `rascunho`) e, para cada uma das três rotas (`/stream`, `/download`, `/thumbnail`), GET com token do dono
    - expect: status 409 com `error: "VIDEO_NOT_READY"`
  2. Atualizar o mesmo vídeo para `status = 'processando'` e repetir as três requisições com token do dono
    - expect: status 409 com `error: "VIDEO_NOT_READY"`
  3. Semear vídeo `pronto` do dono e, para cada uma das três rotas, GET com token do outro usuário autenticado
    - expect: status 404 com `error: "VIDEO_NOT_FOUND"`
  4. Para cada uma das três rotas do vídeo `pronto`, GET sem header `Authorization`
    - expect: status 401
