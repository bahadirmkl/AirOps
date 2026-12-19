"""FastAPI service for turnaround delay risk."""

from __future__ import annotations

import os
from datetime import UTC
from pathlib import Path
from typing import Any

import pandas as pd
import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware

from .config import DEFAULT_ARTIFACT_DIR, PREDICTION_HORIZON_MIN
from .features import FEATURE_COLUMNS, extract_features
from .modeling import ModelBundle, load_bundle
from .monitoring import DISCLAIMER as MONITORING_DISCLAIMER
from .monitoring import DriftMonitor
from .schemas import (
    DriftResponse,
    HealthResponse,
    MetadataResponse,
    OutcomeInput,
    OutcomeResponse,
    PredictionResponse,
    TurnaroundInput,
)

DISCLAIMER = (
    "Synthetic-data prototype; decision support only. "
    "Not for automated dispatch or safety-critical use."
)


def _cutoff(request: TurnaroundInput) -> pd.Timestamp:
    cutoff = request.prediction_time or (
        request.scheduled_off_block - PREDICTION_HORIZON_MIN * pd.Timedelta(minutes=1)
    )
    timestamp = pd.Timestamp(cutoff)
    if timestamp.tzinfo is None:
        timestamp = timestamp.tz_localize("UTC")
    return timestamp.tz_convert("UTC")


def _feature_row(request: TurnaroundInput) -> tuple[dict[str, Any], pd.Timestamp]:
    cutoff = _cutoff(request)
    milestones: list[dict[str, Any]] = [
        milestone.model_dump() for milestone in request.milestones
    ]
    turnaround = request.model_dump()
    try:
        features = extract_features(turnaround, milestones, cutoff)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return features, cutoff


def _risk_band(score: float, threshold: float) -> str:
    if score >= threshold:
        return "high"
    if score >= threshold * 0.6:
        return "medium"
    return "low"


def _available_policies(bundle: ModelBundle) -> list[str]:
    return sorted(bundle.thresholds) or [bundle.default_policy]


def _predict(
    bundle: ModelBundle,
    request: TurnaroundInput,
    policy: str | None = None,
    monitor: DriftMonitor | None = None,
) -> PredictionResponse:
    features, cutoff = _feature_row(request)
    frame = pd.DataFrame([features]).loc[:, list(FEATURE_COLUMNS)]
    selected_policy = policy or bundle.default_policy
    available = _available_policies(bundle)
    if selected_policy not in available:
        raise HTTPException(
            status_code=422,
            detail=(
                f"unknown policy '{selected_policy}'; "
                f"available policies: {', '.join(available)}"
            ),
        )
    threshold = bundle.threshold_for(selected_policy)
    probability = float(bundle.predict_proba(frame)[0])
    raw_probability = float(bundle.raw_predict_proba(frame)[0])
    factors = [
        {
            "feature": factor["feature"],
            "impact": factor["impact"],
            "direction": factor["direction"],
            "value": factor["value"],
        }
        for factor in bundle.explain(features, top_k=5)
    ]
    if monitor is not None:
        # Feature and prediction drift are measured on the scored stream; the
        # outcome for calibration arrives later via /outcome.
        monitor.observe(
            features,
            probability,
            turnaround_id=request.turnaround_id,
            model_version=bundle.metadata.get("model_version"),
        )
    return PredictionResponse(
        turnaround_id=request.turnaround_id,
        risk_score=round(probability, 4),
        raw_risk_score=round(raw_probability, 4),
        calibrated=bundle.calibration_method not in {"", "none"},
        risk_band=_risk_band(probability, threshold),
        threshold=round(threshold, 4),
        policy=selected_policy,
        prediction_time=cutoff.to_pydatetime().astimezone(UTC),
        model_version=bundle.metadata["model_version"],
        top_factors=factors,
        disclaimer=DISCLAIMER,
    )


def create_app(
    bundle: ModelBundle | None = None,
    model_path: Path | None = None,
) -> FastAPI:
    app = FastAPI(
        title="AeroOps Turnaround Risk API",
        version="0.1.0",
        description="Leakage-safe delay-risk scoring for synthetic airport turnaround data.",
    )

    origins = os.getenv(
        "AEROOPS_CORS_ORIGINS",
        "http://localhost:5199,http://localhost:5200,http://127.0.0.1:5199",
    ).split(",")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[origin.strip() for origin in origins if origin.strip()],
        # Vite may fall back to another localhost port when 5199 is busy.
        allow_origin_regex=os.getenv(
            "AEROOPS_CORS_ORIGIN_REGEX",
            r"^http://(localhost|127\.0\.0\.1)(:\d+)?$",
        ),
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
    )

    resolved_path = model_path or Path(
        os.getenv("AEROOPS_MODEL_PATH", DEFAULT_ARTIFACT_DIR / "model.joblib")
    )
    loaded = bundle
    if loaded is None and resolved_path.exists():
        loaded = load_bundle(resolved_path)
    app.state.bundle = loaded
    app.state.model_path = resolved_path
    profile = getattr(loaded, "reference_profile", None) if loaded is not None else None
    app.state.monitor = DriftMonitor(profile) if profile else None

    @app.get("/health", response_model=HealthResponse)
    def health(request: Request) -> HealthResponse:
        current: ModelBundle | None = request.app.state.bundle
        if current is None:
            return HealthResponse(status="degraded", model_loaded=False)
        metadata = current.metadata
        return HealthResponse(
            status="ok",
            model_loaded=True,
            model_version=metadata.get("model_version"),
            model_name=metadata.get("model_name"),
            trained_at=metadata.get("trained_at"),
            threshold=current.threshold,
            default_policy=current.default_policy,
            calibration_method=current.calibration_method,
            monitoring=request.app.state.monitor is not None,
        )

    @app.get("/metadata", response_model=MetadataResponse)
    def metadata(request: Request) -> MetadataResponse:
        current: ModelBundle | None = request.app.state.bundle
        if current is None:
            raise HTTPException(status_code=503, detail="model not loaded")
        selected = current.metrics.get("selected", {})
        policies = current.metrics.get("policies", {})
        return MetadataResponse(
            model_version=current.metadata.get("model_version"),
            model_name=current.metadata.get("model_name"),
            trained_at=current.metadata.get("trained_at"),
            threshold=current.threshold,
            default_policy=current.default_policy,
            label_threshold_min=current.metadata.get("label_threshold_min"),
            prediction_horizon_min=current.metadata.get("prediction_horizon_min"),
            split=current.metadata.get("split"),
            selected_metrics={
                "validation": selected.get("validation"),
                "test": selected.get("test"),
            },
            calibration=(
                current.metadata.get("calibration")
                or current.metrics.get("calibration")
            ),
            threshold_policies={
                "selection": policies.get("validation"),
                "test": policies.get("test"),
                "available": _available_policies(current),
            },
            limitations=current.metrics.get("limitations", []),
        )

    @app.post("/predict", response_model=PredictionResponse)
    def predict(
        request: TurnaroundInput,
        raw_request: Request,
        policy: str | None = Query(
            default=None,
            description="threshold policy: cost_optimal, high_recall or balanced",
        ),
    ) -> PredictionResponse:
        current: ModelBundle | None = raw_request.app.state.bundle
        if current is None:
            raise HTTPException(
                status_code=503,
                detail=(
                    "model not loaded; run `uv run aeroops-train` or set "
                    "AEROOPS_MODEL_PATH"
                ),
            )
        return _predict(current, request, policy, raw_request.app.state.monitor)

    @app.post("/outcome", response_model=OutcomeResponse)
    def report_outcome(request: OutcomeInput, raw_request: Request) -> OutcomeResponse:
        """Record a matured off-block outcome for calibration monitoring.

        In production this is called by the AODB/A-CDM adapter once the actual
        off-block time is known; the dashboard does the same for the flights it
        scored. Only outcomes that match a recorded prediction feed the live
        Brier/ECE tracking.
        """

        monitor: DriftMonitor | None = raw_request.app.state.monitor
        if monitor is None:
            raise HTTPException(
                status_code=503,
                detail=(
                    "drift monitor not loaded; retrain so the artifact carries a "
                    "reference profile"
                ),
            )
        result = monitor.observe_outcome(request.turnaround_id, bool(request.late))
        return OutcomeResponse(
            recorded=True,
            matched_prediction=bool(result["matched"]),
            matured_outcomes=int(result["matured"]),
            late=bool(request.late),
            status=monitor.snapshot()["status"],
            disclaimer=MONITORING_DISCLAIMER,
        )

    @app.get("/drift", response_model=DriftResponse)
    def drift(raw_request: Request) -> DriftResponse:
        monitor: DriftMonitor | None = raw_request.app.state.monitor
        if monitor is None:
            raise HTTPException(
                status_code=503,
                detail=(
                    "drift monitor not loaded; retrain so the artifact carries a "
                    "reference profile"
                ),
            )
        return DriftResponse(**monitor.snapshot())

    return app


app = create_app()


def main() -> None:
    uvicorn.run(
        "aeroops_ml.service:app",
        host=os.getenv("AEROOPS_API_HOST", "127.0.0.1"),
        port=int(os.getenv("AEROOPS_API_PORT", "8000")),
        reload=False,
    )


if __name__ == "__main__":
    main()
