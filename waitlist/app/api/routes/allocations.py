import hmac

from fastapi import APIRouter, Depends, Header, HTTPException, status

from app.core.config import get_settings
from app.schemas.allocation import ProcessCancellationRequest, ProcessCancellationResponse
from app.services.allocation_service import (
    AllocationServiceProtocol,
    PostgresAllocationService,
)

router = APIRouter(prefix="/allocations", tags=["Allocations"])


def verify_internal_api_key(
    x_internal_api_key: str | None = Header(default=None),
) -> None:
    expected = get_settings().internal_api_key
    if expected and (
        not x_internal_api_key or not hmac.compare_digest(x_internal_api_key, expected)
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid internal API key",
        )


def get_allocation_service() -> AllocationServiceProtocol:
    settings = get_settings()
    if not settings.database_url:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="DATABASE_URL is not configured for the waitlist service",
        )
    return PostgresAllocationService(settings.database_url)


@router.post(
    "/process-cancellation",
    response_model=ProcessCancellationResponse,
    dependencies=[Depends(verify_internal_api_key)],
)
def process_cancellation(
    request: ProcessCancellationRequest,
    service: AllocationServiceProtocol = Depends(get_allocation_service),  # noqa: B008
) -> ProcessCancellationResponse:
    """Idempotently allocates a cancelled slot to the next WAITING candidate.

    Delivery guarantee: at-least-once from the backend outbox dispatcher with
    idempotent processing enforced here and by PostgreSQL constraints.
    """
    return service.process_cancellation(request)
