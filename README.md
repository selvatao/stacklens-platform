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

## Kiosk self-healing POC

The POC adds a kiosk agent, incidents, guarded recovery, remote support, an AI investigator and a
knowledge base of equipment manuals and past service tickets.

- POC plan, status, gates and test cases: `docs/kiosk-self-healing-poc-plan.md` (features beyond the POC in its Appendix A)
- End-to-end design with diagrams: `docs/kiosk-self-healing-solution.md`
- Demo with a Windows kiosk: `docs/poc-demo-guide.md`
- Deploy on Render: `docs/deploy-render.md` (Blueprint in `render.yaml`)
- Connecting a kiosk app to the agent: `docs/kiosk-app-integration.md`
- Services: `services/edge-agent` (Go), `services/reference-kiosk`, `services/mock-payment`, `services/fault-kit`
- Sample manuals, tickets and evaluation questions: `docs/samples/knowledge`

The AI features are off by default. `.env.example` lists the switches (`STACKLENS_BRIEF_AI`,
`STACKLENS_INVESTIGATOR`, `STACKLENS_TICKET_AI`, `STACKLENS_DRAFT_AI`, `STACKLENS_EMBEDDINGS`); the
Claude ones also need `ANTHROPIC_API_KEY`. For meaning-based knowledge search on your own servers, install
the Python requirements (`pnpm install:python`), run the embedding service (it downloads a 90 MB model on
first use), set `STACKLENS_EMBEDDINGS=local`, and embed existing passages once with
`POST /api/knowledge/embeddings/backfill`:

```bash
cd services/python && uvicorn src.services.embeddings_service:app --host 127.0.0.1 --port 8006
```
