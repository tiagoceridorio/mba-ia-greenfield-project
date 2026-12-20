# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 9/15 completed

### SI-03.0 — Linha de base verde
- **Status:** completed
- **Tests:** `migrations.integration-spec.ts` 2 passing (repetível em série). Linha de base registrada em 20/12/2026 no container: `npm test` 23 suítes / 144 testes, exit 0, rodado 2× seguidas com a mesma contagem, terminando sozinho (~5 s, sem `--forceExit`); `npm run test:e2e` 3 suítes / 52 testes, exit 0; `npx tsc --noEmit` exit 0; `npm run lint` / `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` com 0 erros e 0 avisos (antes: 150 erros, 40 avisos). Com `--runInBand --forceExit` as contagens são as mesmas.
- **Observations:**
  - **Handle aberto:** com `--detectOpenHandles` o único handle listado é `CustomGC`, registrado pelo addon nativo `@css-inline/css-inline` (carregado pelo `HandlebarsAdapter` do `@nestjs-modules/mailer`). Não é conexão nem timer dos testes e não segura o processo: com as suítes em série o jest sai sozinho. Nenhum `afterAll` precisou mudar.
  - **`QueryFailedError` tipado:** `pg` 8.20 não traz declarações de tipo e `@types/pg` não está instalado; em vez de importar `DatabaseError` do pacote transitivo `pg-protocol`, `channels.service.ts` usa uma interface local `PgDriverError` (`code`, `detail`) em `QueryFailedError<PgDriverError>` e lê os campos de `driverError` (antes lia as cópias no próprio erro). O teste unitário agora monta o erro do driver com `code`/`detail`.
  - **`IsNull()` no lugar de `null as any`:** em `auth.service.integration-spec.ts` (refresh dentro da janela de tolerância), `revoked_at: null` era descartado em silêncio pelo TypeORM; com `IsNull()` a consulta filtra de verdade os tokens ativos e o teste continua passando.
  - **`auth.service.spec.ts`:** além da tipagem, os blocos `describe` passaram a usar um `createMocks()`/`buildTestModule()` comum com `jest.fn` tipados (resolve `unbound-method`); o bloco de `register` ganhou mocks extras que não usa. Asserções iguais (62 antes e depois) e 27 testes passando.
  - **Novo arquivo:** `test/types/auth-responses.ts` (tipos de resposta usados no e2e de auth). `src/test/mailpit.ts` ganhou interfaces das respostas da API do Mailpit.
  - **Concorrência no banco:** rodar suítes de integração e e2e **ao mesmo tempo** (em dois processos) quebra testes que dividem banco/Mailpit, por exemplo `forgotPassword`. Os scripts serializam dentro de cada comando, mas não entre comandos simultâneos.
  - Fora do escopo: o `nestjs-project/CLAUDE.md` ainda manda `npm test -- --runInBand`, o que agora é redundante, e diz que `test:e2e` "already configured", o que só passou a ser verdade agora. Fica para a documentação (SI-03.14).

### SI-03.1 — Infra: dependências e namespaces de configuração (storage, queue, video)
- **Status:** completed
- **Tests:** `env.validation.integration-spec.ts` 19 passing (4 antigos de `SWAGGER_ENABLED` + 15 novos). Conferido também: `npx tsc --noEmit` exit 0; `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` sem erros nem avisos; `npm run test:e2e` 3 suítes / 52 testes (o `AppModule` sobe com o schema novo).
- **Observations:**
  - **Versões fixadas** (`npm install --save-exact` no container, `package.json` e `package-lock.json`): `bullmq@6.9.0`, `@nestjs/bullmq@12.0.2`, `@aws-sdk/client-s3@3.1194.0`, `@aws-sdk/s3-request-presigner@3.1194.0`, `@aws-sdk/lib-storage@3.1194.0`. O major 12 do `@nestjs/bullmq` declara peer `@nestjs/core ^10 || ^11 || ^12` e `bullmq ^3…^6`; `npm ls` lista as cinco sem erro de peer. O `@nestjs-modules/mailer` já trazia `bullmq` como dependência opcional e agora usa a mesma 6.9.0 (deduped).
  - **Regra cruzada no nível do objeto:** o `.custom` do `Joi.object` só roda quando as chaves passaram na validação individual. Com `VIDEO_PART_SIZE_BYTES = 1048576` o erro vem do `min(5 MiB)` da própria chave; a checagem de 10000 partes é coberta por um teste separado (5 MiB × 10000 + 1 byte). As mensagens citam as chaves envolvidas.
  - **`.env`:** chaves novas acrescentadas com valores de desenvolvimento (`STORAGE_ACCESS_KEY=streamtube`, `STORAGE_SECRET_KEY=streamtube-dev-secret`). O SI-03.2 precisa usar os mesmos valores em `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` (ou ajustar os dois). O container `nestjs-api` não foi reiniciado; o Jest lê o `.env` via `dotenv/config`.
  - Fora do escopo: o `npm install` reporta 106 vulnerabilidades (`npm audit`: 1 low, 77 moderate, 24 high, 4 critical), não avaliadas aqui; fica como tarefa separada de auditoria de dependências.

### SI-03.2 — Infra: MinIO, Valkey e FFmpeg no ambiente Compose
- **Status:** completed
- **Tests:** no tests (Infra). Critérios de aceite conferidos em 20/12/2026: `docker compose ps` com `db`, `mailpit`, `minio` (healthy), `valkey` (healthy) e `nestjs-api` em execução; `docker compose exec valkey valkey-cli ping` → `PONG`; `curl -f http://localhost:9000/minio/health/ready` no host → `200`; `ffprobe -version` e `ffmpeg -version` no `nestjs-api` saem com 0 (FFmpeg 5.1.9, Debian 12); a linha `image:` do `minio` contém `@sha256:`.
- **Observations:**
  - **Digest do MinIO:** `cgr.dev/chainguard/minio@sha256:d55f7d1f66811a6c43e045dcbda56809e1d7517af3e873db801970799a4a30b1`, informado pelo usuário (imagem já baixada); `docker pull`/`docker inspect` não foram rodados aqui. Versão que subiu: `RELEASE.2026-12-14T00-10-59Z`.
  - **Credenciais do MinIO sem chaves novas:** em vez de criar `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` no `.env`, o `compose.yaml` interpola `${STORAGE_ACCESS_KEY:?…}`/`${STORAGE_SECRET_KEY:?…}` — os dois lados ficam sempre iguais e o Compose falha com mensagem clara se faltarem. Por isso `.env.example` e `.env` não ganharam chaves.
  - **Healthcheck do MinIO:** a imagem não tem `curl`/`wget`; usa `mc ready local` com `MC_HOST_local=http://<STORAGE_ACCESS_KEY>:<STORAGE_SECRET_KEY>@localhost:9000` no environment do serviço. Assim `nestjs-api` depende de `minio` com `service_healthy` (não precisou do fallback `service_started`).
  - **Volume nomeado:** `minio-data:/data` funcionou com o usuário padrão da imagem (65532), sem erro de permissão; não foi preciso `user:` explícito.
  - **`.env.example` corrigido:** `MAIL_FROM="StreamTube" <noreply@streamtube.com>` quebrava a leitura do `.env` pelo Compose (`unexpected character`) agora que o `compose.yaml` interpola variáveis; passou a `MAIL_FROM=noreply@streamtube.com`, como já recomenda o `nestjs-project/CLAUDE.md`. O `.env` local já estava assim.
  - **Portas:** o `compose.yaml` publica as portas padrão (`6379`, `9000`, `9001`). Nesta máquina um override local fora do repositório (via `COMPOSE_FILE`) publica `valkey` em `16379` e `db` em `5434`, porque 6379/5432 do host estão ocupadas por outros projetos.
  - **Imagem reconstruída:** `docker compose build nestjs-api` + `docker compose up -d` (sem `down`); `db` e `mailpit` não foram recriados.
  - Fora do escopo: o `nestjs-project/CLAUDE.md` ainda lista só `nestjs-api` e `db` em "Services" e só o `pg_isready` na verificação do ambiente; incluir `minio`, `valkey` e as verificações deles fica para a documentação (SI-03.14).

### SI-03.3 — StorageService (S3/MinIO) com presigners interno e público
- **Status:** completed
- **Tests:** 14 passing — `storage.module.spec.ts` 1 + `storage.service.integration-spec.ts` 13 (MinIO real do Compose), rodados 2× seguidas com o mesmo resultado e terminando sozinhos sem `--forceExit`. Conferido também: `npx tsc --noEmit` exit 0; `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` sem erros nem avisos.
- **Observations:**
  - **MinIO e `ListMultipartUploads`:** o MinIO só aplica `Prefix` quando ele é a chave exata do objeto; com prefixo parcial (`videos/`) a resposta vem vazia, e sem prefixo lista tudo (conferido direto no container). `listMultipartUploads(prefix)` mantém a assinatura do plano, mas lista sem `Prefix` e filtra por `key.startsWith(prefix)` no serviço. Um teste a mais prova que uploads fora do prefixo ficam de fora. O sweeper (SI-03.11) usa esse método sem mudança.
  - **Checksums do SDK:** os dois `S3Client` usam `requestChecksumCalculation`/`responseChecksumValidation: 'WHEN_REQUIRED'`, para que as URLs pré-assinadas não levem parâmetros de checksum que o cliente do navegador não teria como enviar. Não está no plano; é ajuste de configuração do cliente.
  - **`Content-Length` assinado:** confirmado contra o MinIO — `PUT` com corpo de tamanho diferente do assinado volta `4xx` e a parte não aparece em `listParts` (era o ponto que o `library-refs.md` pedia para provar).
  - **Escopo do módulo:** `StorageModule` importa `ConfigModule.forFeature(storageConfig)` e **não** foi registrado no `AppModule`; quem o importa é o `VideosModule` (SI-03.6) e o `WorkerModule` (SI-03.10). Constantes do bootstrap (10 tentativas, 1 s) e o `partSize` de 64 MiB ficam em `storage.constants.ts`.
  - **Erros de storage sem tradução:** `headObject` de chave inexistente propaga o `S3ServiceException` 404 do SDK; a conversão em exceção de domínio fica para quem chama (SI-03.6/SI-03.12).
  - **Dados de teste no MinIO:** a integração usa o bucket `streamtube-storage-it` (criado pelo próprio bootstrap e mantido entre execuções), com chaves sob `it-storage/<uuid>/` apagadas e multiparts abortados no `afterAll`; o teste de bootstrap cria um bucket `streamtube-it-<uuid>` e o remove no fim. O bucket de desenvolvimento `streamtube-videos` não é tocado.

### SI-03.4 — Entidade Video e migration
- **Status:** completed
- **Tests:** 12 passing — `video.entity.integration-spec.ts` 9 + `videos.module.spec.ts` 1 + `migrations.integration-spec.ts` 2 (agora 3 migrations / 5 tabelas; o revert desfaz `CreateVideos` e confere que `videos` e `videos_status_enum` somem e que as tabelas de token ficam), rodados 2× com o mesmo resultado. Conferido também em 20/12/2026 no container: `npx tsc --noEmit` exit 0; `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` sem erros nem avisos; `npm test -- --runInBand --forceExit` 27 suítes / 183 testes; `npm run test:e2e` 3 suítes / 52 testes; `npm run migration:run` → `migration:revert` no banco de dev remove a tabela `videos` e o tipo `videos_status_enum`, e um novo `migration:run` recria os dois.
- **Observations:**
  - **Migration gerada** com `npm run migration:generate -- src/database/migrations/CreateVideos` no container → `1797797175786-CreateVideos.ts` (classe `CreateVideos1797797175786`), formatada com Prettier e sem edição manual do SQL. Revisada: `CREATE TYPE videos_status_enum`, `CHECK` `CHK_videos_declared_size_bytes` (`> 0 AND <= 10737418240`), unique de `slug`, FK `channel_id → channels.id ON DELETE CASCADE`, índices `IDX_videos_channel_id`, `IDX_videos_status_processing_started_at` e o parcial `IDX_videos_pending_upload_created_at ... WHERE "upload_id" IS NOT NULL`; o `down` apaga FK, índices, tabela e tipo. Nomes explícitos no `@Check`/`@Index` para o SQL ficar legível.
  - **`enumName` removido:** com `enumName: 'videos_status_enum'` explícito, `typeorm schema:log` acusava uma recriação falsa do tipo e do índice `(status, processing_started_at)`. O TypeORM só preenche `enumName` ao ler o banco quando o nome difere do padrão `<tabela>_<coluna>_enum`, então a comparação dava diferença, e a próxima `migration:generate` sairia com esses ALTERs. O nome padrão já é `videos_status_enum`. Sem a opção, `schema:log` diz que o schema está em dia.
  - **Sem relação inversa em `Channel`:** a regra `.claude/rules/nestjs-entities.md` pede os dois lados da relação, mas o plano (`### Data Model → Video → Relations`) manda não tocar em `Channel` nesta fase; ficou só o `ManyToOne` em `Video`.
  - **`timestamptz`** em `processing_started_at`, `created_at` e `updated_at`, como no Data Model; as tabelas antigas usam `timestamp` sem fuso. A diferença foi mantida de propósito.
  - **`VideosModule`** só importa `TypeOrmModule.forFeature([Video])`, sem `exports` por enquanto (a regra de módulos diz para não exportar por padrão); os SIs seguintes acrescentam serviço e exports conforme precisarem. Registrado no `AppModule`. `MAX_VIDEO_SIZE_BYTES` (10GB) é exportado de `video.entity.ts` e usado no `@Check`.
  - **`cleanAllTables`** agora apaga `videos` antes de `channels`. Isso exige que a tabela `videos` exista no banco de teste, que é o mesmo banco de dev: num banco novo, a migration precisa rodar antes (o `afterAll` do spec de migrations e o `migration:run` cuidam disso).
  - O spec de compilação `videos.module.spec.ts` abre conexão com o banco, como o `channels.module.spec.ts` que já existia; o sufixo `.spec.ts` segue o plano.

### SI-03.5 — Fila BullMQ e produtor de processamento
- **Status:** completed
- **Tests:** 9 passing — `queue.module.spec.ts` 1 + `video-processing.queue.integration-spec.ts` 7 (Valkey real do Compose, host `valkey:6379`, `QUEUE_PREFIX` `streamtube-it-queue-<uuid>` por execução, `obliterate({ force: true })` das duas filas no `afterAll`; depois da execução `valkey-cli --scan --pattern 'streamtube-it-queue-*'` volta vazio) + `videos.module.spec.ts` 1 (ajustado). Conferido também em 20/12/2026 no container: `npx tsc --noEmit` exit 0; `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` sem erros nem avisos; `npx jest --runInBand --forceExit` 29 suítes / 191 testes; `npm run test:e2e` 3 suítes / 52 testes; `npm run build` ok e `require('./dist/app.module.js')` carrega no Node 25.
- **Observations:**
  - **`ioredis` instalado (não previsto no plano):** no BullMQ 6 o `ioredis` deixou de ser dependência direta e virou peer opcional; sem ele, `Queue`/`Worker` falham com "BullMQ could not load the optional 'ioredis' package". Instalado `ioredis@5.11.1` com `--save-exact`. A 6.2.0 (última) não serve: o `typeorm@0.3.28` declara peer opcional `ioredis ^5.0.4` e o npm recusa (ERESOLVE); a 5.11.1 atende `>=5.0.0` do BullMQ e `^5.0.4` do TypeORM, e `npm ls ioredis` mostra uma cópia só (deduped).
  - **Jest e o `@nestjs/bullmq` 12 só-ESM:** `@nestjs/bullmq@12.0.2` e `@nestjs/bull-shared` são `"type": "module"` (o `exports.require` também aponta para ESM). O Node 25 carrega via `require(esm)` (o build roda), mas o Jest não, e qualquer suíte que importe o `QueueModule`/`AppModule` quebrava com `Unexpected token 'export'`. No `package.json` (jest) e no `test/jest-e2e.json`: `transformIgnorePatterns` deixa passar só esses dois pacotes, e uma entrada de `transform` dedicada a eles usa `ts-jest` com `allowJs`, `module: commonjs` e `moduleResolution: node10`. A entrada genérica `^.+\.(t|j)s$` ficou igual.
  - **Correção na revisão do SI-03.5 (versões da fila):** o par `@nestjs/bullmq@12` (só ESM) + `bullmq@6` (sem `ioredis` embutido) exigia `ioredis` explícito e transform do Jest para pacotes de `node_modules`. Na revisão, troquei para `@nestjs/bullmq@11.0.5`, mesma linha major do Nest da aplicação, CommonJS, peer `bullmq ^3…^6`, e `bullmq@5.81.6`, que já traz `ioredis@5.11.1` como dependência. Com isso saíram o `ioredis` explícito e os dois ajustes de Jest (`package.json` e `test/jest-e2e.json` voltaram ao que eram). APIs usadas pelo plano (`Queue`, `Worker`, `upsertJobScheduler`, `UnrecoverableError`) existem no BullMQ 5. Verificado no container: 191 testes, 52 e2e, tsc, lint e build verdes.
  - **`QueueModule`** usa `imports: [ConfigModule.forFeature(queueConfig)]` dentro do `forRootAsync` (e não `ConfigModule` puro), no mesmo padrão do `StorageModule`: assim o módulo compila sozinho no teste e `overrideProvider(queueConfig.KEY)` troca o prefixo. Registrado no `AppModule`. O `VideoQueueModule` importa `ConfigModule.forFeature(videoConfig)` para ler `processingAttempts` (`VIDEO_PROCESSING_ATTEMPTS`).
  - **`videos.module.spec.ts` (SI-03.4) ajustado:** agora que o `VideosModule` importa o `VideoQueueModule`, o teste de compilação também importa o `QueueModule`. Sem ele, o `registerQueue` cai na configuração padrão do BullMQ (`localhost:6379`) e a conexão falha dentro do container.
  - **Constantes a mais** em `video-queue.constants.ts`: `VIDEO_PROCESSING_BACKOFF_DELAY_MS = 10000`, `VIDEO_PROCESSING_FAILED_JOBS_KEPT = 1000` e a interface `ProcessVideoJobData`, para não repetir os literais no consumer (SI-03.10).
  - **Estado `active` no teste:** um `Worker` manual (`processor = null`, `autorun: false`) puxa o job com `getNextJob(token)`; o estado `failed` vem de `moveToFailed(new UnrecoverableError(...))`, porque com `attempts = 3` um erro comum leva o job a `delayed` e não a `failed`.
  - **`localhost` no `.env`:** a regra de aceite vale para a conexão da fila (`QUEUE_HOST=valkey`); o `.env` ainda tem `STORAGE_PUBLIC_ENDPOINT=http://localhost:9000`, que é a URL pública que o navegador usa (SI-03.3), não uma conexão entre containers.
  - Fora do escopo: `database.config.ts`/`env.validation.ts` usam `localhost` como padrão de `DB_HOST` quando a variável falta, contra a regra de rede Docker do `CLAUDE.md`; o `.env` define `DB_HOST=db`, então nada quebra hoje. Fica como tarefa separada.
  - Fora do escopo: o `npm install` segue reportando vulnerabilidades do `npm audit` (já registrado no SI-03.1).

### SI-03.6 — Orquestração do upload no VideosService
- **Status:** completed
- **Tests:** 34 passing — `slug.util.spec.ts` 2 + `videos.service.spec.ts` 20 + `videos.service.integration-spec.ts` 6 (Postgres, MinIO e Valkey reais) + `channels.service.integration-spec.ts` 5 (2 novos de `findByUserId`) + `videos.module.spec.ts` 1 (ajustado). Conferido também em 20/12/2026 no container: `npx tsc --noEmit` exit 0; `npx eslint '{src,apps,libs,test}/**/*.ts' --max-warnings 0` sem erros nem avisos; `npx jest --runInBand --forceExit` 32 suítes / 221 testes; depois da execução `valkey-cli --scan --pattern 'streamtube-it-queue-*'` volta vazio.
- **Observations:**
  - **Fila:** usa só o `VideoProcessingQueue.enqueue` do SI-03.5 (BullMQ 5.81.6 / `@nestjs/bullmq` 11.0.5). Não foi instalado `ioredis` e a configuração do Jest não mudou.
  - **Slug (TD-10):** `insertDraft` usa `repository.insert` fora de transação (cada tentativa é um autocommit, então não há transação abortada) e sorteia outro slug só quando o erro é `23505` com `(slug)` no `detail`. Outras violações de unicidade e a 5ª colisão seguida sobem o erro. O helper `isSlugUniqueViolation` repete a interface `PgDriverError` de `channels.service.ts`; extrair um helper comum de erro do Postgres fica como tarefa separada.
  - **Multipart órfão (não previsto no plano):** se o insert do rascunho falha depois de `createMultipartUpload`, o serviço aborta o multipart e relança o erro do insert. Se o abort também falhar, ele é só registrado em log, para não esconder a causa original; o sweeper (SI-03.11) recolhe o que sobrar.
  - **Falha de enqueue registrada em log e não propagada** (TD-08). É uma exceção deliberada à regra `nestjs-services.md` ("catch termina em throw"): o vídeo já está gravado como `processando` e o sweeper re-enfileira. O `update` roda em autocommit antes do `enqueue`, e o teste unitário confere a ordem das chamadas.
  - **Dono:** o serviço resolve o canal com `ChannelsService.findByUserId` e filtra o vídeo por `{ id | slug, channel_id }`. Usuário sem canal ou vídeo de outro canal dão `VIDEO_NOT_FOUND`; só `createDraft` dá `CHANNEL_NOT_FOUND`.
  - **`expires_in` no `signPart`:** o retorno já traz `{ part_number, url, content_length, expires_in }` no formato do contrato de `POST /videos/:id/part-urls`. Para isso o `VideosService` injeta `storageConfig` (`publicUrlTtlSeconds`), e o `VideosModule` importa `ConfigModule.forFeature(videoConfig)` e `ConfigModule.forFeature(storageConfig)`. O tamanho de parte vem de `videoConfig.partSizeBytes` (`VIDEO_PART_SIZE_BYTES`, 64 MiB).
  - **Retornos:** `completeUpload` e `findBySlugForOwner` devolvem a entidade `Video`; montar a resposta HTTP fica para o controller (SI-03.7). `VideoNotReadyException` foi criada agora, como pede o plano, mas só é usada no SI-03.12.
  - **Arquivo a mais:** `src/videos/videos.constants.ts` (`VIDEO_STORAGE_PREFIX`, `originalObjectKey`, `SLUG_MAX_ATTEMPTS`, `VIDEO_FAILURE_REASONS`).
  - **Integração:** usa o bucket `streamtube-storage-it` com o endpoint público trocado para `http://minio:9000`, porque o teste envia a parte de dentro do container, e um `QUEUE_PREFIX` próprio por execução. O complete real usa um vídeo de 1 MiB, que cabe em uma parte só; o caso de várias partes fica no teste unitário, para não subir 64 MiB. O `afterAll` aborta os multiparts, apaga os objetos e as filas. O caso `UPLOAD_SIZE_MISMATCH` só é coberto no unitário: com as partes já conferidas no `listParts`, o MinIO não tem como chegar a esse estado.
  - **`videos.module.spec.ts`:** agora também confere que o `VideosService` resolve com `ChannelsModule`, `StorageModule` e `VideoQueueModule`.
  - **Lista de tarefas:** a lista persistente (`TaskCreate`) não foi criada nesta sessão; o andamento fica só neste arquivo.

### SI-03.7 — Endpoints de upload e leitura do vídeo
- **Status:** completed
- **Tests:** `test/videos.e2e-spec.ts` 7 passing (autorado a partir de `nestjs-project/specs/videos.plan.md`, um `it` por cenário), rodado 2× seguidas com o mesmo resultado e terminando sozinho. Conferido também em 20/12/2026 no container: `videos.module.spec.ts` 1 passing; `npm run test:e2e` 4 suítes / 59 testes; `npx tsc --noEmit` exit 0; `npx eslint` nos arquivos novos/alterados sem erros nem avisos; depois da execução `valkey-cli --scan --pattern 'streamtube-e2e-queue-*'` volta vazio.
- **Observations:**
  - **Asserts de `part_size`/`content_length` pela configuração (aviso do `/plan-test-specs`):** o e2e lê `partSizeBytes` do provider `videoConfig.KEY` do app e compara `part_size`, `part_count` (`ceil(10737418240 / partSize)`) e `content_length` da parte 1 com esse valor, nunca com `67108864` fixo. Assim o teste continua verde quando o SI-03.13 definir `VIDEO_PART_SIZE_BYTES=5242880` para os e2e. Por isso o teste também não força `VIDEO_PART_SIZE_BYTES` no default, como o `Setup` do spec sugeria.
  - **Isolamento do e2e:** antes do compile o teste define `STORAGE_PUBLIC_ENDPOINT=http://minio:9000` (a parte é enviada com `fetch` de dentro do container), `STORAGE_BUCKET=streamtube-videos-e2e` (o bucket de desenvolvimento não é tocado; o bootstrap do `StorageService` cria o bucket) e um `QUEUE_PREFIX` próprio por execução. O `afterAll` aborta os multiparts, apaga os objetos `videos/<id>/original`, faz `obliterate` das duas filas e limpa as tabelas. Esses overrides de env ficam até o SI-03.13 trazer `test/setup-e2e-env.ts`.
  - **Usuários por teste:** o spec pede `cleanAllTables` no `beforeEach` e usuários criados no `beforeAll`, o que é contraditório (a limpeza apaga os usuários). Os dois usuários (dono e outro) são criados no `beforeEach`, depois da limpeza, pelo fluxo HTTP de registro → confirmação → login (como no `auth.e2e-spec.ts`), com o `ThrottlerStorage` limpo antes.
  - **Grupo OpenAPI no mesmo app:** o Swagger é montado com `buildSwaggerDocument(app)` (inclui o `ApiErrorEnvelope` em `extraModels`) no mesmo app dos outros cenários, em vez de um segundo bootstrap. O teste confere, em `/api/docs-json` e no `openapi.json` exportado, as cinco operações e que cada status de erro do contrato referencia `#/components/schemas/ApiErrorEnvelope`.
  - **Validação do `:slug`:** feita por um DTO de parâmetro (`VideoSlugParamDto`, `@Matches(VIDEO_SLUG_PATTERN)`), que cai no `ValidationExceptionFilter` → `400 VALIDATION_ERROR`; `VIDEO_SLUG_PATTERN` foi acrescentado a `videos.constants.ts`. O DTO leva `@ApiProperty` explícito para o parâmetro de rota sair documentado com o `pattern` mesmo sem o plugin do Swagger. `:id` usa `ParseUUIDPipe`, que também cai em `VALIDATION_ERROR`.
  - **DTOs:** os de requisição (`CreateVideoDto`, `CreatePartUrlDto`) seguem `.claude/rules/nestjs-dtos.md` (só `class-validator` + JSDoc, sem `@ApiProperty`); os de resposta têm `@ApiProperty` em todos os campos. `VideoDto.fromEntity` e `VideoStatusDto.fromEntity` montam a resposta a partir da entidade (`created_at`/`updated_at` em ISO-8601); `createDraft` e `signPart` já devolvem o formato do contrato. Arquivo a mais: `test/types/video-responses.ts`.
  - **`openapi.json` re-exportado** com `npm run openapi:export`; o diff só acrescenta as rotas e schemas de vídeo (586 linhas, nenhuma removida). Não foi passado pelo Prettier, para não reformatar o arquivo inteiro.
  - **Docs:** o Context7 serviu `@nestjs/swagger` 11.4.7; o instalado é 11.4.2 (mesma linha). As APIs usadas (`ApiResponse` com `type`, `ApiProperty` com `nullable`/`enum`/`pattern`) existem nas duas.
  - Fora do escopo: no `openapi.json` exportado os request DTOs aparecem com `"properties": {}` (inclusive os de auth que já existiam), porque o `openapi:export` roda com `ts-node`, onde o plugin do Swagger (`classValidatorShim`) não atua. Com `nest build` o plugin entra; alinhar o export ao plugin (por exemplo exportando a partir do `dist/`) fica como tarefa separada.
  - **Lista de tarefas:** a lista persistente (`TaskCreate`) também não foi criada nesta sessão; o andamento fica só neste arquivo.

### SI-03.8 — Wrapper tipado de FFmpeg/ffprobe
- **Status:** completed
- **Tests:** 20 passing — `ffprobe-parser.spec.ts` 8 + `process-runner.spec.ts` 7 + `ffmpeg.service.integration-spec.ts` 5 (ffmpeg 5.1.9 e MinIO reais do Compose), rodados 2× seguidas com o mesmo resultado (~1 s) e terminando sozinhos sem `--forceExit`. Conferido também em 20/12/2026 no container: `npx tsc --noEmit` exit 0; `npx eslint 'src/ffmpeg/**/*.ts' --max-warnings 0` sem erros nem avisos; depois da execução não sobra processo `ffmpeg` (`pgrep` vazio) nem objeto sob `it-ffmpeg/` no bucket `streamtube-storage-it`.
- **Observations:**
  - **Sem dependência nova e sem Context7:** o wrapper usa só `child_process.spawn` do Node (módulo nativo), então não houve biblioteca para consultar nem instalar.
  - **Arquivos:** `src/ffmpeg/ffmpeg.constants.ts` (binários, argumentos do `ffprobe`, filtro e qualidade da thumbnail, limite de linhas de stderr), `process-runner.ts`, `ffprobe-parser.ts`, `ffmpeg.service.ts`, `ffmpeg.module.ts`. O `FfmpegModule` não foi registrado no `AppModule`: quem o importa é o `VideoProcessingModule` (SI-03.9), que só o `WorkerModule` carrega.
  - **Argumentos globais a mais no `ffmpeg`:** `-nostdin -hide_banner -v error` antes dos argumentos do plano. `-nostdin` evita que o `ffmpeg` tente ler o stdin (que é `ignore` no `spawn`); `-v error` deixa no stderr só as linhas de erro, que é o que o `ProcessFailedError` guarda. Os comandos do plano (`-ss` antes de `-i`, `-map 0:v:0 -map 0:a:0? -c copy -movflags +faststart -f mp4`) ficaram iguais. `atSeconds` vai com 3 casas (`toFixed(3)`) e valor negativo ou não finito lança `RangeError`.
  - **Abort:** `runProcess` mata o filho com `SIGKILL` e só rejeita no evento `close`, ou seja, depois que o processo saiu. O erro é `ProcessAbortedError` com `name === 'AbortError'`. Com o `signal` já abortado, rejeita sem chamar `spawn`. O stderr fica limitado a 64 KiB durante a execução e o erro guarda as últimas 20 linhas.
  - **`ProbeResult` todo anulável:** além de `audio_codec`, os campos `duration_seconds`, `width`, `height`, `video_codec`, `container_format` e `bitrate` voltam `null` quando o `ffprobe` não os informa ou informa `N/A` (as colunas da entidade já são anuláveis). Duração e bitrate caem para os valores do stream de vídeo quando o `format` não os traz. O SI-03.9 precisa tratar `duration_seconds = null` ao calcular `thumbnailOffsetSeconds`.
  - **Fixture e teste de abort:** o vídeo de 3 s (`testsrc` 320x240 + `sine`, H.264/AAC) é gerado com `ffmpeg` numa pasta temporária no `beforeAll` e sobe para `it-ffmpeg/<uuid>/` no bucket `streamtube-storage-it`; nenhum arquivo binário foi versionado. O fixture sai com `moov` depois de `mdat` (padrão do muxer mp4), e o teste confere isso antes de verificar que o remux inverte a ordem. Como o remux de 3 s termina em milissegundos, o teste de abort usa um servidor HTTP local que envia os primeiros 4 KiB e não termina a resposta: o `ffmpeg` fica bloqueado lendo, o teste confirma com `pgrep -f <uuid da URL>` que ele está rodando, aborta, e confere a rejeição em menos de 2 s e que o processo sumiu.
  - **Sem teste de compilação do módulo:** o plano não pede um para o `FfmpegModule`, que não tem imports configurados; a integração já compila o módulo junto com o `StorageModule`.

### SI-03.9 — Política de processamento do vídeo (VideoProcessingService)
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.10 — Worker de processamento (consumer, entrypoint e container)
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.11 — Varredura periódica (uploads parados e processamento travado)
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.12 — Entrega de mídia: streaming, download e thumbnail
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.13 — E2E do fluxo completo contra a infraestrutura do Compose
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.14 — Documentação do ambiente de vídeo
- **Status:** pending
- **Tests:** pending
- **Observations:** none
