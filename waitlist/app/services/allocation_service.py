from typing import Protocol
from uuid import uuid4

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine

from app.schemas.allocation import ProcessCancellationRequest, ProcessCancellationResponse


class AllocationServiceProtocol(Protocol):
    def process_cancellation(
        self, request: ProcessCancellationRequest
    ) -> ProcessCancellationResponse: ...


class PostgresAllocationService:
    """Idempotently allocates a released interview slot to the oldest WAITING candidate.

    Uses PostgreSQL row locking (FOR UPDATE / SKIP LOCKED) and relies on the
    partial unique index `uq_bookings_one_active_per_slot` so retries and
    duplicate deliveries can never create more than one ACTIVE replacement booking.
    """

    def __init__(self, database_url: str) -> None:
        self._engine: Engine = create_engine(database_url, pool_pre_ping=True)

    def process_cancellation(
        self, request: ProcessCancellationRequest
    ) -> ProcessCancellationResponse:
        with self._engine.begin() as conn:
            # Lock the outbox row to serialize concurrent retries for the same event.
            outbox_row = conn.execute(
                text(
                    """
                    SELECT id, status
                    FROM outbox_events
                    WHERE idempotency_key = :idempotency_key
                    FOR UPDATE
                    """
                ),
                {"idempotency_key": request.idempotency_key},
            ).mappings().first()

            if outbox_row and outbox_row["status"] == "COMPLETED":
                return ProcessCancellationResponse(
                    status="already_processed",
                    idempotency_key=request.idempotency_key,
                    slot_id=request.released_slot_id,
                )

            # Lock the slot row so two different workers cannot allocate it simultaneously.
            conn.execute(
                text("SELECT id FROM interview_slots WHERE id = :slot_id FOR UPDATE"),
                {"slot_id": request.released_slot_id},
            )

            existing_active = conn.execute(
                text(
                    """
                    SELECT id
                    FROM bookings
                    WHERE slot_id = :slot_id AND status = 'ACTIVE'
                    LIMIT 1
                    """
                ),
                {"slot_id": request.released_slot_id},
            ).mappings().first()

            if existing_active:
                return ProcessCancellationResponse(
                    status="already_processed",
                    idempotency_key=request.idempotency_key,
                    slot_id=request.released_slot_id,
                    booking_id=str(existing_active["id"]),
                )

            next_entry = conn.execute(
                text(
                    """
                    SELECT id, candidate_id
                    FROM waitlist_entries
                    WHERE slot_id = :slot_id AND status = 'WAITING'
                    ORDER BY created_at ASC
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED
                    """
                ),
                {"slot_id": request.released_slot_id},
            ).mappings().first()

            if not next_entry:
                return ProcessCancellationResponse(
                    status="no_waitlist_candidate",
                    idempotency_key=request.idempotency_key,
                    slot_id=request.released_slot_id,
                )

            conn.execute(
                text(
                    """
                    UPDATE waitlist_entries
                    SET status = 'ASSIGNED', assigned_at = NOW()
                    WHERE id = :entry_id
                    """
                ),
                {"entry_id": next_entry["id"]},
            )

            new_booking_id = str(uuid4())
            inserted = conn.execute(
                text(
                    """
                    INSERT INTO bookings (id, candidate_id, slot_id, status, updated_at)
                    VALUES (:id, :candidate_id, :slot_id, 'ACTIVE', NOW())
                    ON CONFLICT (slot_id) WHERE status = 'ACTIVE' DO NOTHING
                    RETURNING id
                    """
                ),
                {
                    "id": new_booking_id,
                    "candidate_id": next_entry["candidate_id"],
                    "slot_id": request.released_slot_id,
                },
            ).mappings().first()

            if not inserted:
                raise RuntimeError(
                    f"Slot {request.released_slot_id} already received an ACTIVE booking"
                )

            return ProcessCancellationResponse(
                status="allocated",
                idempotency_key=request.idempotency_key,
                slot_id=request.released_slot_id,
                booking_id=str(inserted["id"]),
                waitlist_entry_id=str(next_entry["id"]),
            )
