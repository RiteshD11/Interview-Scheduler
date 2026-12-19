from typing import Literal

from pydantic import BaseModel, Field


class ProcessCancellationRequest(BaseModel):
    event_id: str = Field(..., min_length=1)
    idempotency_key: str = Field(..., min_length=1)
    released_slot_id: str = Field(..., min_length=1)
    booking_id: str = Field(..., min_length=1)
    cancellation_version: int = Field(..., ge=1)


class ProcessCancellationResponse(BaseModel):
    status: Literal["allocated", "already_processed", "no_waitlist_candidate"]
    idempotency_key: str
    slot_id: str
    booking_id: str | None = None
    waitlist_entry_id: str | None = None
