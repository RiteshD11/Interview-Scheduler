from fastapi.testclient import TestClient

from app.api.routes.allocations import get_allocation_service
from app.core.config import get_settings
from app.main import create_app
from app.schemas.allocation import ProcessCancellationRequest, ProcessCancellationResponse


class FakeAllocationService:
    """In-memory idempotent test double enforcing one replacement booking per slot."""

    def __init__(self) -> None:
        self.processed_keys: set[str] = set()
        self.active_bookings_by_slot: dict[str, str] = {}
        self.waitlist_by_slot: dict[str, list[tuple[str, str]]] = {
            "slot-1": [("wl-1", "cand-2"), ("wl-2", "cand-3")]
        }
        self.allocations_created: int = 0

    def process_cancellation(
        self, request: ProcessCancellationRequest
    ) -> ProcessCancellationResponse:
        if (
            request.idempotency_key in self.processed_keys
            or request.released_slot_id in self.active_bookings_by_slot
        ):
            return ProcessCancellationResponse(
                status="already_processed",
                idempotency_key=request.idempotency_key,
                slot_id=request.released_slot_id,
                booking_id=self.active_bookings_by_slot.get(request.released_slot_id),
            )

        queue = self.waitlist_by_slot.get(request.released_slot_id, [])
        if not queue:
            self.processed_keys.add(request.idempotency_key)
            return ProcessCancellationResponse(
                status="no_waitlist_candidate",
                idempotency_key=request.idempotency_key,
                slot_id=request.released_slot_id,
            )

        waitlist_entry_id, _candidate_id = queue.pop(0)
        self.allocations_created += 1
        new_booking_id = f"booking-replacement-{self.allocations_created}"
        self.processed_keys.add(request.idempotency_key)
        self.active_bookings_by_slot[request.released_slot_id] = new_booking_id

        return ProcessCancellationResponse(
            status="allocated",
            idempotency_key=request.idempotency_key,
            slot_id=request.released_slot_id,
            booking_id=new_booking_id,
            waitlist_entry_id=waitlist_entry_id,
        )


def test_process_cancellation_is_idempotent_on_duplicate_delivery() -> None:
    app = create_app()
    fake_service = FakeAllocationService()
    app.dependency_overrides[get_allocation_service] = lambda: fake_service
    client = TestClient(app)

    payload = {
        "event_id": "evt-1",
        "idempotency_key": "booking-cancelled:booking-1:1",
        "released_slot_id": "slot-1",
        "booking_id": "booking-1",
        "cancellation_version": 1,
    }

    first = client.post("/api/allocations/process-cancellation", json=payload)
    duplicate = client.post("/api/allocations/process-cancellation", json=payload)

    assert first.status_code == 200
    assert first.json()["status"] == "allocated"
    assert first.json()["waitlist_entry_id"] == "wl-1"

    assert duplicate.status_code == 200
    assert duplicate.json()["status"] == "already_processed"
    assert duplicate.json()["booking_id"] == first.json()["booking_id"]
    assert fake_service.allocations_created == 1


def test_process_cancellation_rejects_invalid_internal_key(monkeypatch) -> None:
    monkeypatch.setenv("INTERNAL_API_KEY", "super-secret-internal-key")
    get_settings.cache_clear()
    try:
        app = create_app()
        fake_service = FakeAllocationService()
        app.dependency_overrides[get_allocation_service] = lambda: fake_service
        client = TestClient(app)

        payload = {
            "event_id": "evt-2",
            "idempotency_key": "booking-cancelled:booking-2:1",
            "released_slot_id": "slot-1",
            "booking_id": "booking-2",
            "cancellation_version": 1,
        }

        response = client.post("/api/allocations/process-cancellation", json=payload)
        assert response.status_code == 401
        assert fake_service.allocations_created == 0
    finally:
        get_settings.cache_clear()


def test_process_cancellation_validates_payload() -> None:
    app = create_app()
    fake_service = FakeAllocationService()
    app.dependency_overrides[get_allocation_service] = lambda: fake_service
    client = TestClient(app)

    response = client.post(
        "/api/allocations/process-cancellation",
        json={"idempotency_key": "booking-cancelled:b1:0", "cancellation_version": 0},
    )
    assert response.status_code == 422
