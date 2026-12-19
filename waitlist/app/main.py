from fastapi import FastAPI

from app.api.routes.allocations import router as allocations_router
from app.api.routes.health import router as health_router
from app.core.config import get_settings


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title=settings.app_name,
        version="0.1.0",
        description="Automatically allocates cancelled interview slots to waitlisted candidates.",
    )
    app.include_router(health_router, prefix="/api")
    app.include_router(allocations_router, prefix="/api")
    return app


app = create_app()
