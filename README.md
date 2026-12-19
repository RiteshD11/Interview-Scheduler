# Interview Scheduler

A production-minded interview scheduling platform where admins create interview slots, candidates book available slots, and a Python waitlist service automatically allocates cancelled slots.

## Tech Stack

- **Frontend:** React, TypeScript, Vite, React Router, Vitest, Testing Library
- **Backend:** Node.js, Express, TypeScript, Prisma ORM, Argon2, JWT (HTTP-only cookies), Zod, Swagger/OpenAPI, Vitest, Supertest
- **Waitlist Service:** Python, FastAPI, Pydantic Settings, SQLAlchemy, psycopg, Pytest, Ruff
- **Database:** PostgreSQL 16 (via Docker Compose)

## Repository Structure

```text
Interview Scheduler/
├── frontend/          # React + TypeScript + Vite client (port 5173)
├── backend/           # Node.js + Express + TypeScript API (port 4000)
├── waitlist/          # Python + FastAPI waitlist service (port 8000)
├── docs/              # Architecture and technical documentation
├── docker-compose.yml # PostgreSQL database container
├── .env.example       # Root environment variables for Docker Compose
└── .gitignore
```

## Prerequisites

- Node.js 22+ and npm 11+
- Python 3.11+ (tested with Python 3.13)
- Docker Desktop / Docker Compose (for PostgreSQL)

## Environment Setup

Copy the example environment files and replace placeholder values with local development secrets:

### PowerShell (Windows)

```powershell
Copy-Item .env.example .env
Copy-Item backend/.env.example backend/.env
Copy-Item frontend/.env.example frontend/.env
Copy-Item waitlist/.env.example waitlist/.env
```

### Bash (macOS / Linux)

```bash
cp .env.example .env
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
cp waitlist/.env.example waitlist/.env
```

Generate a strong `JWT_SECRET` (at least 32 characters) in `backend/.env`.

## Running Services Independently

### 1. Database (PostgreSQL)

```bash
docker compose up -d postgres
```

Check container status:

```bash
docker compose ps
```

### 2. Backend API (Node.js + Express + Prisma)

```bash
cd backend
npm install
npm run prisma:generate
npm run prisma:validate
# Once PostgreSQL is running and backend/.env is configured:
npm run prisma:migrate -- --name init
npm run dev
```

- API Health: `http://localhost:4000/api/health`
- Swagger UI: `http://localhost:4000/api/docs`
- OpenAPI JSON: `http://localhost:4000/api/docs.json`

### 3. Waitlist Service (Python + FastAPI)

#### PowerShell (Windows)

```powershell
cd waitlist
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000
```

#### Bash (macOS / Linux)

```bash
cd waitlist
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000
```

- Service Health: `http://localhost:8000/api/health`
- Swagger UI: `http://localhost:8000/docs`
- OpenAPI JSON: `http://localhost:8000/openapi.json`

### 4. Frontend (React + Vite)

```bash
cd frontend
npm install
npm run dev
```

- App URL: `http://localhost:5173`

## Verification & Quality Checks

### Backend

```bash
cd backend
npm run typecheck
npm run lint
npm run build
npm test
npm run prisma:validate
```

### Frontend

```bash
cd frontend
npm run typecheck
npm run lint
npm run build
npm test
```

### Waitlist

```bash
cd waitlist
.\.venv\Scripts\python -m pytest
.\.venv\Scripts\python -m ruff check .
```

## Current Status

Project initialization is complete (structure, configs, Prisma schema foundation, Docker Compose for PostgreSQL, health endpoints, OpenAPI docs setup, and test runners). Application features (authentication, admin slot management, candidate booking, and waitlist auto-allocation) will be implemented in the next step.
