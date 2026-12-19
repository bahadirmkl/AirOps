"""Pydantic contracts for the turnaround risk API."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from .config import (
    DEFAULT_RISK_POLICY,
    LABEL_THRESHOLD_MIN,
    MILESTONE_CODES,
    MILESTONE_SEQUENCE,
    PREDICTION_HORIZON,
)


class MilestoneInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    code: str
    sequence: int | None = Field(default=None, ge=0)
    planned_start: AwareDatetime
    planned_end: AwareDatetime
    actual_start: AwareDatetime | None = None
    actual_end: AwareDatetime | None = None

    @model_validator(mode="after")
    def _validate_milestone(self) -> MilestoneInput:
        if self.code not in MILESTONE_CODES:
            raise ValueError(f"unsupported milestone code: {self.code}")
        if self.planned_end < self.planned_start:
            raise ValueError("planned_end must be >= planned_start")
        if self.sequence is None:
            self.sequence = MILESTONE_SEQUENCE[self.code]
        return self


class TurnaroundInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    turnaround_id: str
    flight_key: str | None = None
    airline: str
    aircraft_type: str
    stand_id: str
    pier: str
    is_remote: bool = False
    wide: bool = False
    pax: int = Field(ge=0)
    bags: int = Field(ge=0)
    seats: int = Field(gt=0)
    deicing: bool = False
    weather_score: float = Field(ge=0, le=1)
    wind_kt: float = Field(ge=0)
    visibility_km: float = Field(ge=0)
    temperature_c: float = Field(ge=-60, le=60)
    scheduled_on_block: AwareDatetime
    scheduled_off_block: AwareDatetime
    actual_on_block: AwareDatetime | None = None
    taxi_out_min: int = Field(ge=0)
    ctot: AwareDatetime | None = None
    active_turnarounds_at_cutoff: int = Field(ge=0)
    milestones: list[MilestoneInput]
    prediction_time: AwareDatetime | None = None

    @model_validator(mode="after")
    def _validate_turnaround(self) -> TurnaroundInput:
        if self.scheduled_off_block <= self.scheduled_on_block:
            raise ValueError("scheduled_off_block must be after scheduled_on_block")
        codes = [milestone.code for milestone in self.milestones]
        if len(codes) != len(set(codes)):
            raise ValueError("milestone codes must be unique")
        if self.prediction_time is None:
            self.prediction_time = self.scheduled_off_block - PREDICTION_HORIZON
        if self.prediction_time >= self.scheduled_off_block:
            raise ValueError("prediction_time must be before scheduled_off_block")
        if self.actual_on_block is None:
            for milestone in self.milestones:
                if milestone.code == "ON_BLOCK":
                    self.actual_on_block = milestone.actual_end
                    break
        return self


class RiskFactor(BaseModel):
    feature: str
    impact: float
    direction: Literal["increases_risk", "decreases_risk"]
    value: Any = None


class PredictionResponse(BaseModel):
    turnaround_id: str
    risk_score: float = Field(ge=0, le=1)
    # Kalibrasyon öncesi ham model skoru; teşhis ve karşılaştırma için.
    raw_risk_score: float | None = Field(default=None, ge=0, le=1)
    calibrated: bool = True
    risk_band: Literal["low", "medium", "high"]
    threshold: float
    policy: str = DEFAULT_RISK_POLICY
    prediction_time: datetime
    model_version: str
    top_factors: list[RiskFactor]
    disclaimer: str


class HealthResponse(BaseModel):
    status: Literal["ok", "degraded"]
    model_loaded: bool
    model_version: str | None = None
    model_name: str | None = None
    trained_at: str | None = None
    threshold: float | None = None
    default_policy: str | None = None
    calibration_method: str | None = None
    monitoring: bool = False


class OutcomeInput(BaseModel):
    """Matured turnaround outcome reported by the AODB / A-CDM feed.

    Either send ``late`` directly or send ``scheduled_off_block`` and let the
    service apply the same label rule used in training.
    """

    model_config = ConfigDict(extra="forbid")

    turnaround_id: str
    actual_off_block: AwareDatetime
    scheduled_off_block: AwareDatetime | None = None
    late: bool | None = None

    @model_validator(mode="after")
    def _validate_outcome(self) -> OutcomeInput:
        if self.late is None:
            if self.scheduled_off_block is None:
                raise ValueError("late or scheduled_off_block is required")
            minutes = (
                self.actual_off_block - self.scheduled_off_block
            ).total_seconds() / 60
            self.late = minutes >= LABEL_THRESHOLD_MIN
        return self


class OutcomeResponse(BaseModel):
    recorded: bool
    matched_prediction: bool
    matured_outcomes: int
    late: bool
    status: Literal["ok", "watch", "alert"]
    disclaimer: str


class DriftResponse(BaseModel):
    status: Literal["ok", "watch", "alert"]
    generated_at: datetime
    window: dict[str, Any]
    prediction: dict[str, Any] | None = None
    features: dict[str, Any]
    calibration: dict[str, Any]
    thresholds: dict[str, Any]
    reference: dict[str, Any]
    disclaimer: str


class MetadataResponse(BaseModel):
    model_version: str | None = None
    model_name: str | None = None
    trained_at: str | None = None
    threshold: float | None = None
    default_policy: str | None = None
    label_threshold_min: int | None = None
    prediction_horizon_min: int | None = None
    split: dict[str, Any] | None = None
    selected_metrics: dict[str, Any] | None = None
    calibration: dict[str, Any] | None = None
    threshold_policies: dict[str, Any] | None = None
    limitations: list[str] = []
