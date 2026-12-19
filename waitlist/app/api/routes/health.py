from datetime import UTC, datetime

from fastapi import APIRouter

router = APIRouter(prefix="/health", tags=["System"])


@router.get("")
def health_check() -> dict[str, str]:
    return {
        "status": "ok",
        "service": "interview-scheduler-waitlist",
        "timestamp": datetime.now(UTC).isoformat(),
    }
