# StackLens Platform Runtime Plan

## Goal

Keep a clean folder that contains only the files needed to install, build, start, and configure the core StackLens platform.

## Included runtime files

- `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc`, `.nvmrc`: package manager and workspace setup.
- `apps/web`: React/Vite frontend source and build config.
- `apps/api`: Express API source and API build config.
- `packages/shared`: shared Drizzle/Zod schemas used by both frontend and API.
- `drizzle`, `drizzle.config.ts`: database migration state/config.
- `services/python`: Python AI runtime for vector search, embeddings, anomaly detection, active learning, and deep-learning prediction/suggestion support. `src/services/embeddings_service.py` (port 8006) is the optional local embedder for kiosk knowledge search.
- `services/edge-agent`, `services/reference-kiosk`, `services/mock-payment`, `services/fault-kit`: the kiosk self-healing POC (agent, reference kiosk app, mock payment service, fault injection). The Node services sit outside the pnpm workspace.
- `docs`: the kiosk POC plan and design, the kiosk app integration guide, and sample manuals, tickets and evaluation questions in `docs/samples/knowledge`.
- `version-data.json`: copied into API build output and served by app/version endpoints.
- `.env.example`: safe runtime environment template.
- `docker-compose.yml`: local PostgreSQL plus optional Python AI runtime.

## Deliberately excluded

- `node_modules`, `dist`, build caches, generated reports, logs, uploaded files, local databases.
- Tests, Playwright reports, debug HTML files, temporary scripts, backups, SQL dumps, pitch decks, and presentation assets. Docs other than the kiosk POC docs above.
- POS demo apps, legacy backend, Kafka/OpenTelemetry/Elasticsearch infrastructure, duplicate legacy `python-services`, and Python logs/PIDs/caches.

## Run plan

1. Install dependencies: `pnpm install`.
2. Create `.env` from `.env.example`.
3. Start local Postgres if needed: `docker compose up -d postgres`.
4. Apply database schema: `pnpm db:push`.
5. Build the platform: `pnpm build`.
6. Start production mode: `pnpm start`.
7. For development mode, run `pnpm dev`.
8. For enhanced AI/RAG, run the Python service with either `pnpm install:python && pnpm start:python` or `docker compose up -d python-ai`.
9. Kiosk POC AI features (incident brief, investigator, ticket summaries, drafts, embeddings) are off until switched on in `.env`; see `.env.example` and the plan's phase 4–6 status.
