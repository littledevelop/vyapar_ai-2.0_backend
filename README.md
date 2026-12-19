# VyaparAI API

This repository contains the Express/TypeScript API and the Render Blueprint.

## Render deployment

Deploy this repository's `render.yaml` as a Render Blueprint. It creates:

- The API web service, with `/api/health` as its health check.
- A private MySQL 8 service with a 10 GB persistent disk. Its initial database schema is loaded from `database/render-mysql/schema.sql`.

Set `FRONTEND_URL` in the API service to the exact Vercel origin. The database host and generated password are referenced from the private MySQL service; they are not committed to this repository.

For an existing database, run `database/render-mysql/migrations/001-add-demo-flag.sql` once before deploying the updated API. The Blueprint enables `ENABLE_DEMO_LOGIN`; set the same variable to `true` manually if the API service is not managed by this Blueprint. Public demo sign-in uses a separate, read-only account and never writes to customer accounts.

Existing databases need the additive pricing and statement-import changes in `database/render-mysql/migrations/002-product-prices-bank-statements.sql` before deploying this version. The API also checks and applies these missing columns/indexes at startup.

The MySQL service is self-managed and its compute plan and disk are billable. Configure regular logical backups with `mysqldump`; do not rely on disk snapshots alone to restore a live database. Existing local database records are not copied automatically.

Add `OPENAI_API_KEY` to the API service's secret environment variables only if you want the OpenAI-backed assistant features.

## Local development

Create `backend/.env` with the MySQL connection settings, then run:

```powershell
npm install
npm run dev
```

Never commit `.env` files or provider credentials.
