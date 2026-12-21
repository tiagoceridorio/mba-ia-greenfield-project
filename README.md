# StreamTube — Plataforma de Compartilhamento de Vídeos

Projeto da disciplina **Desenvolvimento de Aplicações de IA** do MBA de Engenharia de Software com IA da [Full Cycle](https://fullcycle.com.br).

Este é um projeto greenfield desenvolvido para demonstrar como construir uma aplicação do zero utilizando IA de forma adequada no processo de desenvolvimento.

## Professor

<a href="https://github.com/argentinaluiz">
    <img src="https://avatars.githubusercontent.com/u/4926329?v=4?s=100" width="100px;" alt=""/>
    <br />
    <sub>
        <b>Luiz Carlos</b>
    </sub>
</a>

---

## Quadro Branco

- [Quadro Branco](./whiteboard.png)

---

## 🎨 Design System (Figma)

- [FC Tube.fig](./FC%20Tube.fig) — arquivo-fonte do **design system** do projeto no Figma.
- [FC Tube sem padrão.fig](./FC%20Tube%20sem%20padrao.fig) — arquivo-fonte puro, sem tokens, cores, tipografia e espaçamento.

Contém os fundamentos visuais do StreamTube — tokens (cores, tipografia, espaçamento, raios), componentes e as telas da plataforma. É a referência de design para a implementação do frontend: os componentes em `next-frontend/components/ui` (shadcn) e os tokens em `next-frontend/app/globals.css` derivam deste arquivo. Abra-o no Figma (`Arquivo → Importar`) para consultar especificações e estados visuais.

---

## 📋 Pré-requisitos

- Docker e Docker Compose
- Node.js v25+ (para rodar os testes E2E do Playwright no host)
- npm

## 🏗️ Arquitetura

O projeto é um monorepo baseado em containers Docker. Cada subprojeto sobe sua própria stack via `docker compose`.

- **Frontend** (Next.js 16, App Router + React Server Components) — interface da plataforma. Segue o **modelo BFF**: o navegador nunca chama a API NestJS diretamente; todo tráfego passa por Route Handlers same-origin em `app/api/**`, que fazem proxy server-side para a API.
- **API** (NestJS 11) — regras de negócio, autenticação (JWT + refresh token rotation), envio de e-mails e acesso ao banco.
- **Database** (PostgreSQL 17) — usuários, canais, tokens de autenticação e vídeos.
- **Email Service** (Mailpit) — captura os e-mails transacionais (confirmação de conta e recuperação de senha) em uma UI local.
- **Video Worker** (`video-worker`, mesmo código da API com entrypoint `src/worker.ts`) — consome a fila e roda `ffprobe`/FFmpeg: metadados, thumbnail e, quando o codec toca no navegador, uma cópia com *faststart* para streaming.
- **Object Storage** (MinIO, S3-compatível) — vídeo original, cópia de reprodução e thumbnail. O upload vai **direto do cliente para o MinIO**, por URLs pré-assinadas de multipart; os bytes do vídeo nunca passam pela API.
- **Message Queue** (BullMQ sobre Valkey) — fila `video-processing` e fila de manutenção com o *sweeper* de uploads abandonados e vídeos parados.

O diagrama de arquitetura completo (C4) está em `docs/diagrams/software-arch.mermaid`.

## 🚀 Como rodar

Os dois subprojetos têm stacks Docker **separadas**. Suba primeiro o backend, rode as migrations e depois o frontend.

### 1. Backend (NestJS + PostgreSQL + Mailpit + MinIO + Valkey + worker)

```bash
cd nestjs-project

# Arquivo de ambiente (apenas na primeira vez) — o compose lê dele as credenciais do MinIO
cp .env.example .env

# Sobe API, banco, Mailpit, MinIO, Valkey e o worker de vídeo
docker compose up -d

# Instala dependências (apenas na primeira vez)
docker compose exec nestjs-api npm install

# Cria o schema do banco (obrigatório — synchronize está desabilitado)
docker compose exec nestjs-api npm run migration:run

# Sobe o servidor de desenvolvimento em watch mode
docker compose exec -d nestjs-api npm run start:dev
```

O worker (`video-worker`) sobe com o `docker compose up -d`: o comando do container já é `npm run start:worker:dev`. Na primeira vez, antes do `npm install`, esse comando ainda não existe e o container sai (código 127); como `video-worker` e `nestjs-api` têm `restart: unless-stopped`, o Docker volta a subi-lo sozinho (com espera crescente entre as tentativas, de até 1 minuto) e ele passa a rodar assim que o `npm install` termina — não é preciso subi-lo à mão. Ele está pronto quando `docker compose logs video-worker` mostra `listening on queue "video-processing"`; para não esperar a próxima tentativa, rode `docker compose restart video-worker`.

Serviços disponíveis:

| Serviço | URL / Porta |
|---------|-------------|
| API NestJS | http://localhost:3000 |
| PostgreSQL | `localhost:5432` (db/user/senha: `streamtube`) |
| Mailpit (UI de e-mails) | http://localhost:8025 |
| MinIO (API S3 / console) | http://localhost:9000 / http://localhost:9001 (login: `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` do `.env`) |
| Valkey (fila) | `localhost:6379` |
| Swagger (opcional) | http://localhost:3000/api/docs — habilite com `SWAGGER_ENABLED=true` |

### 2. Frontend (Next.js)

```bash
cd next-frontend

# Garanta que o .env.local existe (veja .env.example)
# API_URL aponta para o backend; SESSION_PASSWORD protege a sessão (iron-session)

docker compose up -d
docker compose exec next-frontend npm install        # apenas na primeira vez
docker compose exec -d next-frontend npm run dev
```

A aplicação ficará disponível em **http://localhost:3001**.

> As stacks são separadas, então o frontend acessa o backend via `host.docker.internal:3000` (configurado em `next-frontend/.env.local` e no `extra_hosts` do compose).

## 🧪 Testes

### Backend (Jest)

```bash
cd nestjs-project
docker compose exec nestjs-api npm test               # unitários + integração
docker compose exec nestjs-api npm run test:e2e       # end-to-end (HTTP via supertest)
docker compose exec nestjs-api npm run test:cov       # cobertura
```

Sufixos: `*.spec.ts` (unitário), `*.integration-spec.ts` (integração com banco real), `*.e2e-spec.ts` (end-to-end). Os testes rodam em série (`--runInBand`) contra a infraestrutura real do Compose: PostgreSQL, MinIO, Valkey e FFmpeg, sem mocks desses serviços.

- Os testes usam um banco próprio, `streamtube_test`, criado e migrado automaticamente no primeiro `npm test`, além de bucket e prefixo de fila de teste. Rodar a suíte não apaga dados do ambiente de desenvolvimento.
- O e2e do fluxo completo (`test/videos-upload-flow.e2e-spec.ts`) envia um MP4 em partes direto ao MinIO e espera o container `video-worker` real levar o vídeo a `pronto`. Por depender do worker, ele usa os recursos de desenvolvimento e remove ao final só o que criou.

### Frontend (Vitest + Playwright)

```bash
cd next-frontend
docker compose exec next-frontend npm test            # unitários + integração (Vitest + MSW)
npx playwright test                                   # end-to-end (no host, com dev server em MSW_ENABLED=true)
```

Sufixos: `*.test.ts(x)` (unitário), `*.integration.test.ts(x)` (Route Handlers com MSW), `*.e2e-spec.ts` (Playwright). MSW intercepta as chamadas à API NestJS — os testes nunca batem no backend real.

## ✅ Funcionalidades implementadas

**Fase 01 — Configuração base** e **Fase 02 — Autenticação** estão concluídas (backend + frontend). **Fase 03 — Upload e Processamento de Vídeos** está concluída no backend (a interface de vídeo fica para as próximas fases).

### Autenticação (Fase 02)

Fluxo completo de **cadastro → confirmação por e-mail → login → recuperação de senha**, com canal criado automaticamente para cada usuário (a partir do prefixo do e-mail).

Endpoints da API (`nestjs-project`):

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /auth/register` | Cadastro de usuário (cria usuário + canal) |
| `GET /auth/confirm-email?token=` | Confirmação de conta via link do e-mail |
| `POST /auth/resend-confirmation` | Reenvio do e-mail de confirmação |
| `POST /auth/login` | Login (retorna access + refresh token) |
| `POST /auth/refresh` | Rotação de refresh token (com family + grace period) |
| `POST /auth/logout` | Revoga os refresh tokens da sessão |
| `POST /auth/forgot-password` | Solicita e-mail de recuperação de senha |
| `POST /auth/reset-password` | Redefine a senha via token |
| `GET /auth/me` | Dados do usuário autenticado (protegido por JWT) |

Telas e Route Handlers BFF (`next-frontend`):

- `/(auth)/signup`, `/(auth)/login`, `/(auth)/forgot-password` — formulários com React Hook Form + Zod e validação inline.
- `app/api/auth/{signup,login,logout,forgot-password}` — proxy same-origin para a API.

Segurança: senhas com **Argon2**, **JWT** com `JwtAuthGuard` global (opt-out via `@Public()`), **rotação de refresh token** com detecção de reuso, **rate limiting** (`ThrottlerGuard`) nos endpoints de auth, e sessão no navegador via **iron-session** (cookies HTTP-only).

### Vídeos (Fase 03)

Fluxo: **pré-cadastro como rascunho → upload em partes direto ao storage → conclusão → processamento automático → streaming e download**.

1. `POST /videos` cria o vídeo como `rascunho`, com uma URL única (`slug` aleatório de 11 caracteres, protegido por `UNIQUE` no banco) e abre um upload multipart no MinIO. Limite: 10 GB.
2. Para cada parte (64 MiB), `POST /videos/:id/part-urls` devolve uma URL pré-assinada; o cliente faz o `PUT` da parte **direto no MinIO**. O tamanho de cada parte vai assinado na URL, então o storage recusa parte maior.
3. `POST /videos/:id/upload/complete` fecha o multipart, confere o tamanho real, muda o status para `processando` e publica o job na fila.
4. O worker extrai duração, resolução e codecs, gera a thumbnail e muda o status para `pronto`, ou para `erro` com o motivo em `failure_reason`.
5. `GET /videos/:slug/stream` e `/download` redirecionam (302) para URLs pré-assinadas do MinIO. O streaming usa requisições `Range` (resposta `206`), sem baixar o arquivo inteiro; o download vem com `Content-Disposition: attachment` e o nome original.

| Método & Rota | Descrição |
|---------------|-----------|
| `POST /videos` | Pré-cadastra o vídeo (rascunho) e abre o upload multipart |
| `POST /videos/:id/part-urls` | URL pré-assinada de uma parte |
| `POST /videos/:id/upload/complete` | Conclui o upload e enfileira o processamento |
| `DELETE /videos/:id/upload` | Cancela o upload e apaga o rascunho |
| `GET /videos/:slug` | Dados e status do vídeo |
| `GET /videos/:slug/stream` | Streaming (302 → URL com suporte a `Range`) |
| `GET /videos/:slug/download` | Download (302 → URL com `Content-Disposition: attachment`) |
| `GET /videos/:slug/thumbnail` | Thumbnail (302 → URL da imagem) |

Todas as rotas exigem o access token e só enxergam vídeos do próprio canal; vídeo de outro canal responde 404. Status no banco: `rascunho → processando → pronto | erro`.

Robustez:
- **Concorrência na conclusão:** conclusão e cancelamento travam a linha do vídeo, e duas conclusões simultâneas resultam em uma 200 e outra 409.
- **Processamento pertence a uma execução:** cada execução reivindica o vídeo com um token, e só ela marca `pronto` ou `erro`. O prazo do job vale para o processamento inteiro.
- **Upload abandonado:** o *sweeper* aborta uploads parados há 24 h e reenfileira vídeos parados em `processando`.

Detalhes completos (contratos, erros, decisões e variáveis de ambiente) estão em `nestjs-project/CLAUDE.md`, `docs/decisions/technical-decisions-phase-03-videos.md` e `docs/phases/phase-03-videos/`. Problemas comuns: `docs/troubleshooting/videos.md`.

## 🛠️ Estrutura do Projeto

```
green-field-ia-project/
├── docs/
│   ├── project-plan.md                  # Planejamento geral do projeto
│   ├── phases/                          # Planos e implementação por fase
│   │   ├── phase-01-configuracao-base/
│   │   ├── phase-02-auth/               # Auth (backend)
│   │   ├── phase-02-auth-frontend/      # Auth (frontend)
│   │   └── phase-03-videos/             # Vídeos: contexto, validação, plano, progresso, library-refs
│   ├── decisions/                       # Decisões técnicas por fase
│   ├── troubleshooting/                 # Guias de problemas comuns (vídeos)
│   └── diagrams/
│       └── software-arch.mermaid        # Diagrama de arquitetura (C4)
├── nestjs-project/                      # Backend API (NestJS 11)
│   ├── src/
│   │   ├── auth/                        # Cadastro, login, JWT, refresh, reset de senha
│   │   ├── users/                       # Entidade e serviço de usuários
│   │   ├── channels/                    # Canal 1:1 por usuário (nickname do e-mail)
│   │   ├── mail/                        # Envio de e-mails (templates Handlebars)
│   │   ├── common/                      # Filtros, pipes e exceptions de domínio
│   │   ├── config/                      # Configs namespaced (Joi)
│   │   ├── database/                    # data-source, migrations e seeds
│   │   ├── videos/                      # Módulo de vídeos: upload, status, mídia, sweeper
│   │   ├── storage/                     # Cliente S3/MinIO e URLs pré-assinadas
│   │   ├── queue/                       # Conexão BullMQ/Valkey
│   │   ├── ffmpeg/                      # Wrapper de ffprobe/ffmpeg (spawn sem shell)
│   │   ├── video-processing/            # Consumer da fila e processamento (worker)
│   │   ├── worker/                      # WorkerModule (só fila, banco e storage; sem HTTP)
│   │   └── worker.ts                    # Entrypoint do worker de vídeo
│   ├── test/                            # Testes e2e
│   ├── compose.yaml                     # Docker Compose (API, worker, PostgreSQL, Mailpit, MinIO, Valkey)
│   └── Dockerfile.dev
├── next-frontend/                       # Frontend (Next.js 16, App Router)
│   ├── app/                             # Rotas, layouts, páginas e Route Handlers BFF
│   ├── components/                      # Componentes de auth, UI (shadcn) e ícones
│   ├── lib/                             # env, api (openapi-fetch), auth/session
│   ├── mocks/                           # MSW (handlers + server)
│   ├── tests/                           # E2E (Playwright)
│   ├── compose.yaml                     # Docker Compose (dev server)
│   └── Dockerfile.dev
├── CLAUDE.md                            # Instruções para IA
├── FC Tube.fig                          # Design system do projeto (Figma)
├── whiteboard.png                       # Quadro branco do projeto
└── README.md
```

## 📚 Fases do Projeto

| Fase | Descrição | Status |
|------|-----------|--------|
| **01** | Configuração Base do Projeto | ✅ Concluída |
| **02** | Cadastro, Login e Gerenciamento de Conta | ✅ Concluída |
| **03** | Upload e Processamento de Vídeos | ✅ Concluída (backend) |
| **04** | Gerenciamento de Vídeos e Canal | ⏳ Planejada |
| **05** | Página de Visualização do Vídeo | ⏳ Planejada |
| **06** | Interações Sociais (Likes, Comentários, Inscrições) | ⏳ Planejada |
| **07** | Página Inicial, Busca e Finalização | ⏳ Planejada |

Detalhes completos em `docs/project-plan.md`.

## 📖 Stack Tecnológica

| Camada | Tecnologia |
|--------|------------|
| Frontend | Next.js 16, React 19, TypeScript, Tailwind CSS 4, shadcn/ui, React Hook Form + Zod, iron-session, openapi-fetch |
| Backend | NestJS 11, TypeScript, TypeORM, JWT, Argon2, Mailer (Handlebars) |
| Vídeo | MinIO (S3) com `@aws-sdk/client-s3`, BullMQ sobre Valkey, FFmpeg/ffprobe |
| Banco de Dados | PostgreSQL 17 |
| E-mail (dev) | Mailpit |
| Containerização | Docker, Docker Compose |
| Testes | Jest, Supertest (backend); Vitest, MSW, Playwright (frontend) |
| Qualidade | ESLint, Prettier |
</content>

## ⚠️ Limitações conhecidas

- **Dependências da base:** `npm audit` aponta vulnerabilidades em pacotes que já vinham no projeto base (Fases 01–02). Nenhuma vem dos pacotes adicionados na Fase 03; a atualização ficou fora do escopo desta fase.
- **Extensão `uuid-ossp`:** as migrations usam `uuid_generate_v4()` mas não criam a extensão. Ela é instalada pelo TypeORM quando a conexão carrega as entidades (o que acontece na API e no setup dos testes). Isso vem das migrations da base.
- **Reprodução garantida só para H.264** (com áudio AAC ou MP3, ou sem áudio): só esses vídeos ganham a cópia com *faststart*. Os demais (por exemplo VP9 ou HEVC) ficam `pronto` servindo o original, com `playback_compatible=false`, e podem não tocar em todo navegador; não há transcodificação nesta fase.
