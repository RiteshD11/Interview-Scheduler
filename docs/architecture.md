# Architecture Overview

Interview Scheduler is structured as a clean monorepo with independently runnable services:

- **Frontend (`frontend/`)**: React + TypeScript + Vite SPA communicating with the backend API using credentials (`httpOnly` cookies).
- **Backend (`backend/`)**: Node.js + Express + TypeScript REST API using Prisma ORM with PostgreSQL, Argon2 password hashing, JWT authentication in HTTP-only cookies, and Swagger/OpenAPI docs at `/api/docs`.
- **Waitlist (`waitlist/`)**: Python + FastAPI microservice responsible for automatically allocating cancelled interview slots to waitlisted candidates (FIFO ordering). FastAPI serves its OpenAPI docs at `/docs`.
- **Database (`docker-compose.yml`)**: PostgreSQL 16 managed via Docker Compose for local development.

## High-Level Data Flow

```text
React Frontend (5173)
       |
       v (HTTP-only JWT cookie)
Express Backend (4000) <---> PostgreSQL (5432)
       |                           ^
       v (internal HTTP)           |
FastAPI Waitlist (8000) -----------+
```

## Current Initialization Scope

This repository is initialized with:
- Service skeletons and modular folder layouts
- Prisma schema foundation for `User`, `InterviewSlot`, `Booking`, and `WaitlistEntry`
- Health check endpoints and OpenAPI specs across backend and waitlist
- TypeScript, ESLint, Ruff, Vitest, Supertest, and Pytest setup

Domain features (authentication, slot management, bookings, and automated waitlist allocation) will be implemented in subsequent steps.
