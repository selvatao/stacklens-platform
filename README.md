# StackLens Platform

This is the clean core runtime folder for StackLens.

```bash
cp .env.example .env
pnpm install
docker compose up -d postgres
pnpm db:push
pnpm build
pnpm start
```

The production server listens on `PORT` from `.env` and serves both the API and the built frontend.

For enhanced prediction/suggestion features, start the Python AI service too:

```bash
pnpm install:python
pnpm start:python
```

Or run it through Docker:

```bash
docker compose up -d python-ai
```

See `PLAN.md` for what was included and what was intentionally left out.

Deploy on Render: `docs/deploy-render.md` (Blueprint in `render.yaml`).
