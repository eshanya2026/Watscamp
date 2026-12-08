# MAPIMS WhatsApp Campaigns

Hospital communications platform for MAPIMS administrators to draft announcements in plain language, preview them in a WhatsApp-style mobile frame, select staff from the Employee Directory, schedule or dispatch runs asynchronously via WATI, reuse or duplicate campaigns, and analyze reports.

## Architecture

- **Frontend (`frontend/`)**: React + TypeScript + Vite + Tailwind CSS
- **Application API (`backend/`)**: Node.js + Express + TypeScript + Mongoose + shared AI provider interface (Gemini default, Groq fallback, plus explicitly labeled local demo mode)
- **Async Dispatch & Webhooks (`rust-dispatcher/`)**: Rust (`axum` + `tokio` + `mongodb` + `reqwest`) bounded-concurrency dispatcher and idempotent webhook processor
- **Shared Rules (`shared/campaign-rules.json`)**: Single source of truth for dispatch eligibility, template gates, retry/concurrency limits, sanitization, and reporting definitions read by both Express and Rust
- **Database**: MongoDB (`docker-compose.yml`)

## Prerequisites

- Node.js 22+ and npm
- Rust (`rustc` / `cargo`)
- Docker (or local MongoDB 7)

## Quick Local Startup (Demo Mode)

In Demo Mode (`DEMO_MODE=true`, `WATI_MODE=demo`), the entire workflow runs locally without external credentials or real WhatsApp sends.

1. **Copy environment template**:
   ```bash
   cp .env.example .env
   ```
   *(Default `.env.example` keeps `DEMO_MODE=true` and `WATI_MODE=demo`. To point at Docker MongoDB below, set `MONGODB_URI=mongodb://127.0.0.1:27027/mapims_watscamp`.)*

   Set a password for each of the four staff accounts in the root `.env` before starting the backend. The backend applies email and password changes to existing staff accounts at startup. With Docker Compose, recreate the backend container to reload the file.

2. **Start MongoDB**:
   ```bash
   docker compose up -d
   ```

3. **Install dependencies and seed the 554-employee demo dataset** (exercises directory selection numbers `1..503` and edge cases up to `555`):
   ```bash
   cd backend && npm install && npm run seed
   cd ../frontend && npm install
   ```

4. **Start the three services** (in separate terminals):
   - **Express API** (`http://127.0.0.1:4000`):
     ```bash
     cd backend && npm run dev
     ```
   - **Rust WATI Dispatcher & Webhook Service** (`http://127.0.0.1:4010`):
     ```bash
     cd rust-dispatcher && cargo run
     ```
   - **React Frontend** (`http://localhost:5173`):
     ```bash
     cd frontend && npm run dev
     ```

5. **Sign in**:
   Open `http://localhost:5173`. Sign in with one of the four staff accounts configured in `.env`.

## Running Tests

- Backend unit tests: `cd backend && npm test`
- Rust rules & eligibility unit tests: `cd rust-dispatcher && cargo test`
- Frontend typecheck & production build: `cd frontend && npx tsc -b && npm run build`

## Switching to Live Mode

Set `DEMO_MODE=false`, `WATI_MODE=live`, and supply valid `GEMINI_API_KEY` (plus optional `GROQ_API_KEY` fallback), `WATI_API_BASE_URL`, `WATI_API_TOKEN`, `WATI_WEBHOOK_SECRET`, and a strong `JWT_SECRET` in `.env`. Live mode never silently substitutes demo responses.

