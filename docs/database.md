# Database Architecture

Interview Scheduler uses **PostgreSQL 16** managed via **Prisma ORM** (`backend/prisma/schema.prisma`) with custom SQL migrations for constraints that Prisma schema syntax cannot express natively.

## Entity-Relationship Diagram

```mermaid
erDiagram
    USERS ||--o{ BOOKINGS : "places"
    USERS ||--o{ WAITLIST_ENTRIES : "joins"
    USERS ||--o{ PASSWORD_RESET_TOKENS : "requests"
    INTERVIEWERS ||--o{ INTERVIEW_SLOTS : "conducts"
    INTERVIEW_SLOTS ||--o{ BOOKINGS : "has"
    INTERVIEW_SLOTS ||--o{ WAITLIST_ENTRIES : "queues"

    USERS {
        uuid id PK
        string name
        string email UK
        string password_hash
        UserRole role "ADMIN | CANDIDATE"
        timestamptz created_at
        timestamptz updated_at
    }

    INTERVIEWERS {
        uuid id PK
        string name
        string email UK
        timestamptz created_at
    }

    INTERVIEW_SLOTS {
        uuid id PK
        uuid interviewer_id FK
        timestamptz start_time
        timestamptz end_time
        SlotStatus status "AVAILABLE | CANCELLED | COMPLETED"
        timestamptz created_at
        timestamptz updated_at
    }

    BOOKINGS {
        uuid id PK
        uuid candidate_id FK
        uuid slot_id FK
        BookingStatus status "ACTIVE | CANCELLED | COMPLETED"
        timestamptz created_at
        timestamptz updated_at
    }

    WAITLIST_ENTRIES {
        uuid id PK
        uuid candidate_id FK
        uuid slot_id FK
        WaitlistStatus status "WAITING | ASSIGNED | EXPIRED"
        timestamptz created_at
        timestamptz assigned_at
    }

    OUTBOX_EVENTS {
        uuid id PK
        string event_type
        uuid aggregate_id
        string idempotency_key UK
        jsonb payload
        OutboxEventStatus status "PENDING | PROCESSING | COMPLETED | FAILED"
        int retry_count
        timestamptz created_at
        timestamptz processed_at
        timestamptz locked_at
        string last_error
    }

    PASSWORD_RESET_TOKENS {
        uuid id PK
        uuid user_id FK
        string token_hash UK
        timestamptz expires_at
        timestamptz used_at
        timestamptz created_at
    }
```

## Tables Overview

| Table | Purpose | Delete Behavior |
| --- | --- | --- |
| `users` | Stores candidates and admins with Argon2 password hashes and RBAC role. | Referenced with `RESTRICT` from `bookings` to preserve booking history; `CASCADE` to `waitlist_entries` and `password_reset_tokens`. |
| `interviewers` | Stores interviewer profiles assigned to interview slots. | Referenced with `RESTRICT` from `interview_slots`. |
| `interview_slots` | Represents scheduled interview windows (`timestamptz`). | `CHECK (end_time > start_time)` enforces valid intervals; `RESTRICT` from `bookings`; `CASCADE` to `waitlist_entries`. |
| `bookings` | Links a candidate to an interview slot with lifecycle status (`ACTIVE`, `CANCELLED`, `COMPLETED`). | Historical cancelled/completed rows are preserved. |
| `waitlist_entries` | FIFO queue of candidates waiting for a specific slot. | Allows re-entering the waitlist after an earlier entry becomes `EXPIRED` or `ASSIGNED`. |
| `outbox_events` | Durable transactional outbox for asynchronous events consumed by the Python waitlist service. | Never silently dropped; supports retries, locking, and error tracking. |
| `password_reset_tokens` | Stores hashed, time-limited, single-use password reset tokens. | `CASCADE` on user deletion. |

## Partial Unique Indexes

Prisma cannot declare PostgreSQL partial unique indexes (`WHERE ...`) directly in `schema.prisma`, so they are defined in the custom section of `backend/prisma/migrations/20261219124600_init_database_architecture/migration.sql`:

1. **One active booking per candidate across all slots:**
   ```sql
   CREATE UNIQUE INDEX "uq_bookings_one_active_per_candidate"
   ON "bookings" ("candidate_id")
   WHERE "status" = 'ACTIVE';
   ```
   A candidate can accumulate historical `CANCELLED` or `COMPLETED` bookings, but PostgreSQL strictly prevents concurrent or duplicate `ACTIVE` bookings.

2. **One active booking per interview slot:**
   ```sql
   CREATE UNIQUE INDEX "uq_bookings_one_active_per_slot"
   ON "bookings" ("slot_id")
   WHERE "status" = 'ACTIVE';
   ```
   Prevents double-booking race conditions even under simultaneous HTTP requests.

3. **No duplicate active waitlist entries per candidate and slot:**
   ```sql
   CREATE UNIQUE INDEX "uq_waitlist_one_waiting_per_candidate_slot"
   ON "waitlist_entries" ("candidate_id", "slot_id")
   WHERE "status" = 'WAITING';
   ```
   Blocks duplicate `WAITING` entries while allowing historical `ASSIGNED` or `EXPIRED` entries.

4. **Globally unique outbox event idempotency key:**
   ```sql
   CREATE UNIQUE INDEX "outbox_events_idempotency_key_key"
   ON "outbox_events" ("idempotency_key");
   ```
   Each logical event gets a deterministic key such as `booking-cancelled:<bookingId>:<cancellationVersion>`. Different bookings can each emit their own `BOOKING_CANCELLED` event, while retrying the same cancellation is rejected by the unique constraint and safely returns the existing event.

## Interviewer Overlap Prevention

To prevent an interviewer from being scheduled for overlapping slots under concurrent writes, the migration enables `btree_gist` and creates a GiST exclusion constraint:

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "interview_slots"
ADD CONSTRAINT "excl_interview_slots_no_interviewer_overlap"
EXCLUDE USING gist (
    "interviewer_id" WITH =,
    tstzrange("start_time", "end_time", '[)') WITH &&
)
WHERE ("status" <> 'CANCELLED');
```

- Uses `tstzrange(..., '[)')` (half-open interval) so back-to-back slots such as `10:00–11:00` and `11:00–12:00` are **allowed**, while `10:30–11:30` is **rejected** with `exclusion_violation` (`23P01`).
- Excludes `CANCELLED` slots so administrators can safely reschedule a replacement slot over a cancelled window.
- Paired with `CHECK ("end_time" > "start_time")` so zero-length or reversed time ranges are rejected at the database layer.

## Transactional Outbox Reliability

When a booking is cancelled, the backend must update the booking and persist the cancellation event inside **one atomic PostgreSQL transaction**:

1. Mark the `bookings` row as `CANCELLED` (and update slot availability if appropriate).
2. Insert a row into `outbox_events` with:
   - `id`: UUID (also serves as `cancellationEventId`)
   - `event_type`: `'BOOKING_CANCELLED'`
   - `aggregate_id`: cancelled `booking.id`
   - `idempotency_key`: `booking-cancelled:<bookingId>:<cancellationVersion>`
   - `payload`: JSONB containing at minimum `cancellationEventId`, `releasedSlotId`, `bookingId`, and `cancellationVersion`
   - `status`: `'PENDING'`

### Delivery Guarantee: At-Least-Once With Idempotent Consumers

This platform intentionally provides **at-least-once delivery**, **not** exactly-once delivery:
- A cancellation event may be delivered more than once if the Python waitlist service finishes committing a replacement booking and the network response is lost before the backend updates `outbox_events.status = 'COMPLETED'`.
- **Safe duplicate insertion (no aborted transactions):** `createBookingCancelledOutboxEvent` uses PostgreSQL-native `INSERT ... ON CONFLICT ("idempotency_key") DO NOTHING` followed by `SELECT`, rather than catching Prisma `P2002` inside a transaction block (which would put PostgreSQL into `25P02: current transaction is aborted`).
- **No lost events on downtime:** `dispatchBookingCancelledOutboxEvent` marks an event `COMPLETED` **only after** receiving a valid `2xx` confirmation from the Python waitlist service. If Python is unavailable, times out, or returns an error/invalid payload, the event is transitioned to `FAILED` with `retry_count` incremented and `last_error` saved so it remains retryable.
- **No double allocation on retry:** The Python waitlist service locks the outbox event and slot rows (`FOR UPDATE`), checks whether the event is already `COMPLETED` or an `ACTIVE` booking already exists for the slot, uses `FOR UPDATE SKIP LOCKED` on `waitlist_entries`, and relies on PostgreSQL's `uq_bookings_one_active_per_slot` partial unique index (`ON CONFLICT (slot_id) WHERE status = 'ACTIVE' DO NOTHING`).

### Reliability Properties
- **Survives Python downtime:** Events remain durably persisted in PostgreSQL if the FastAPI waitlist service is offline or restarting.
- **Safe polling & concurrency:** Partial index `idx_outbox_events_pollable` accelerates fetching `PENDING` / `FAILED` rows. Workers should claim rows using `FOR UPDATE SKIP LOCKED`, set `status = 'PROCESSING'`, and record `locked_at`.
- **Idempotency & retries:**
  - `outbox_events_idempotency_key_key` ensures retrying the same cancellation cannot create duplicate outbox events, while allowing different bookings to produce independent cancellation events.
  - Both the backend dispatcher and Python waitlist consumer enforce idempotency so retries cannot allocate a slot twice.
  - Transient failures increment `retry_count` (enforced `>= 0` via CHECK constraint), record `last_error`, and allow safe backoff retries.

## Verification Script

Once PostgreSQL is running and migrations are applied, validate all constraints with:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/prisma/verify_constraints.sql
```

The script executes inside a transaction and finishes with `ROLLBACK`, leaving no test data behind.
