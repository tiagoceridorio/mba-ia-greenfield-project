# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 1/15 completed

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
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.2 — Infra: MinIO, Valkey e FFmpeg no ambiente Compose
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.3 — StorageService (S3/MinIO) com presigners interno e público
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.4 — Entidade Video e migration
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.5 — Fila BullMQ e produtor de processamento
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.6 — Orquestração do upload no VideosService
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.7 — Endpoints de upload e leitura do vídeo
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.8 — Wrapper tipado de FFmpeg/ffprobe
- **Status:** pending
- **Tests:** pending
- **Observations:** none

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
