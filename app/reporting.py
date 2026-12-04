import os

from fastapi import APIRouter, Depends, FastAPI, HTTPException
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.middleware.sessions import SessionMiddleware

from . import auth, experiments
from .database import get_db
from .models import ExperimentRun


router = APIRouter()
router.include_router(experiments.read_router, prefix="/experiments")


def create_app() -> FastAPI:
    if not os.getenv("DATABASE_URL"):
        raise RuntimeError("Set DATABASE_URL for the reporting instance")
    secret = os.getenv("REVOKELAB_REPORT_SESSION_SECRET")
    if not secret:
        raise RuntimeError("Set REVOKELAB_REPORT_SESSION_SECRET for the reporting instance")

    app = FastAPI(title="RevokeLab Reports")
    app.add_middleware(
        SessionMiddleware,
        secret_key=secret,
        session_cookie="revokelab_report_session",
        same_site="lax",
        https_only=os.getenv("REVOKELAB_SECURE_COOKIES", "true").lower() == "true",
        max_age=3600,
    )
    app.include_router(auth.router)
    app.include_router(router)
    return app


@router.get("/health", tags=["reports"])
def health(database: Session = Depends(get_db)) -> dict[str, str]:
    try:
        database.execute(select(ExperimentRun.id).limit(1))
    except SQLAlchemyError:
        raise HTTPException(status_code=503, detail="Report database unavailable") from None
    return {
        "status": "ok",
        "service": "revokelab-reports",
        "instance": os.getenv("REVOKELAB_INSTANCE_ID", "reports"),
    }
