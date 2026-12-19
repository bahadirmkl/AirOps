"""Leakage-safe feature extraction for turnaround delay risk.

Every feature is computed as of a prediction cutoff (default: 30 minutes before
scheduled off-block). Actual milestone times are used only when they happened
at or before that cutoff. Future actuals and the off-block outcome are never
read, which keeps training and serving on the same contract.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from datetime import timedelta
from typing import Any

import numpy as np
import pandas as pd

from .config import (
    LABEL_THRESHOLD_MIN,
    MILESTONE_SEQUENCE,
    PREDICTION_HORIZON_MIN,
)
from .data import TurnaroundDataset

NUMERIC_FEATURES: tuple[str, ...] = (
    "pax",
    "bags",
    "seats",
    "pax_load_factor",
    "weather_score",
    "wind_kt",
    "visibility_km",
    "temperature_c",
    "scheduled_turnaround_min",
    "taxi_out_min",
    "active_turnarounds_at_cutoff",
    "scheduled_hour",
    "day_of_week",
    "is_weekend",
    "ctot_present",
    "ctot_slack_min",
    "ctot_delta_min",
    "on_block_recorded",
    "on_block_delay_min",
    "minutes_since_on_block",
    "completed_count",
    "progress_ratio",
    "overdue_count",
    "overdue_planned_min",
    "remaining_planned_min",
    "slack_min",
    "max_delay_so_far",
    "sum_delay_so_far",
    "mean_delay_so_far",
    "last_completed_delay",
    "is_remote",
    "deicing",
    "is_widebody",
    "hour_sin",
    "hour_cos",
)

CATEGORICAL_FEATURES: tuple[str, ...] = (
    "airline",
    "aircraft_type",
    "stand_id",
    "pier",
    "current_milestone",
    "last_completed_milestone",
)

FEATURE_COLUMNS: tuple[str, ...] = NUMERIC_FEATURES + CATEGORICAL_FEATURES

META_COLUMNS: tuple[str, ...] = (
    "turnaround_id",
    "flight_key",
    "flight_date",
    "scheduled_off_block",
    "actual_off_block",
    "off_block_delay_min",
    "late",
)


def _as_timestamp(value: Any) -> pd.Timestamp | None:
    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        return None
    timestamp = pd.Timestamp(value)
    if timestamp.tzinfo is None:
        timestamp = timestamp.tz_localize("UTC")
    return timestamp.tz_convert("UTC")


def _circular_hour(hour: int) -> tuple[float, float]:
    angle = 2 * np.pi * hour / 24
    return float(np.sin(angle)), float(np.cos(angle))


def extract_features(
    turnaround: Mapping[str, Any],
    milestones: Iterable[Mapping[str, Any]],
    cutoff: pd.Timestamp,
) -> dict[str, Any]:
    """Build one feature row at ``cutoff``.

    ``turnaround`` is a flight-level record; ``milestones`` is the long-form
    milestone list for that turnaround. The function is deliberately shared by
    training and the API to avoid training-serving skew.
    """

    milestones = list(milestones)
    cutoff = _as_timestamp(cutoff)
    scheduled_on = _as_timestamp(turnaround.get("scheduled_on_block"))
    scheduled_off = _as_timestamp(turnaround.get("scheduled_off_block"))
    if cutoff is None or scheduled_on is None or scheduled_off is None:
        raise ValueError("cutoff, scheduled_on_block and scheduled_off_block are required")

    actual_on = _as_timestamp(turnaround.get("actual_on_block"))
    if actual_on is None:
        for milestone in milestones:
            if str(milestone.get("code")) == "ON_BLOCK":
                actual_on = _as_timestamp(milestone.get("actual_end"))
                break

    on_block_recorded = actual_on is not None and actual_on <= cutoff
    on_block_delay_min = (
        (actual_on - scheduled_on).total_seconds() / 60 if on_block_recorded else np.nan
    )
    minutes_since_on_block = (
        (cutoff - actual_on).total_seconds() / 60 if on_block_recorded else np.nan
    )

    ordered = sorted(
        milestones,
        key=lambda item: int(
            item.get("sequence", MILESTONE_SEQUENCE.get(str(item.get("code")), 99))
        ),
    )

    completed_count = 0
    completed_planned_min = 0.0
    total_planned_min = 0.0
    remaining_planned_min = 0.0
    overdue_count = 0
    overdue_planned_min = 0.0
    max_delay_so_far = 0.0
    sum_delay_so_far = 0.0
    last_completed_delay = np.nan
    last_completed_milestone = "NONE"
    current_milestone = "NONE"

    for milestone in ordered:
        planned_end = _as_timestamp(milestone.get("planned_end"))
        if planned_end is None:
            continue
        planned_start = _as_timestamp(milestone.get("planned_start")) or planned_end
        planned_duration = max(0.0, (planned_end - planned_start).total_seconds() / 60)
        total_planned_min += planned_duration

        actual_end = _as_timestamp(milestone.get("actual_end"))
        observed = actual_end is not None and actual_end <= cutoff
        if observed:
            delay = (actual_end - planned_end).total_seconds() / 60
            completed_count += 1
            completed_planned_min += planned_duration
            max_delay_so_far = max(max_delay_so_far, delay)
            sum_delay_so_far += delay
            last_completed_delay = delay
            last_completed_milestone = str(milestone.get("code"))
        else:
            if current_milestone == "NONE":
                current_milestone = str(milestone.get("code"))
            if planned_end <= cutoff:
                overdue_count += 1
                overdue_planned_min += (cutoff - planned_end).total_seconds() / 60
                remaining_planned_min += planned_duration
            elif planned_start <= cutoff < planned_end:
                remaining_planned_min += (planned_end - cutoff).total_seconds() / 60
            else:
                remaining_planned_min += planned_duration

    progress_ratio = completed_planned_min / total_planned_min if total_planned_min > 0 else 0.0
    mean_delay_so_far = sum_delay_so_far / completed_count if completed_count else 0.0
    slack_min = (scheduled_off - cutoff).total_seconds() / 60 - remaining_planned_min

    ctot = _as_timestamp(turnaround.get("ctot"))
    pax = float(turnaround.get("pax", 0))
    seats = max(1.0, float(turnaround.get("seats", 1)))
    scheduled_hour = scheduled_on.hour
    hour_sin, hour_cos = _circular_hour(scheduled_hour)
    # hour_sin/hour_cos are kept as model inputs below; named locals make the
    # circular representation explicit and reviewable.

    airline = str(turnaround.get("airline", "UNKNOWN"))
    aircraft_type = str(turnaround.get("aircraft_type", "UNKNOWN"))
    stand_id = str(turnaround.get("stand_id", "UNKNOWN"))
    pier = str(turnaround.get("pier", "UNKNOWN"))

    features: dict[str, Any] = {
        "pax": pax,
        "bags": float(turnaround.get("bags", 0)),
        "seats": seats,
        "pax_load_factor": pax / seats,
        "weather_score": float(turnaround.get("weather_score", 0)),
        "wind_kt": float(turnaround.get("wind_kt", 0)),
        "visibility_km": float(turnaround.get("visibility_km", 0)),
        "temperature_c": float(turnaround.get("temperature_c", 0)),
        "scheduled_turnaround_min": (scheduled_off - scheduled_on).total_seconds() / 60,
        "taxi_out_min": float(turnaround.get("taxi_out_min", 0)),
        "active_turnarounds_at_cutoff": float(
            turnaround.get("active_turnarounds_at_cutoff", 0)
        ),
        "scheduled_hour": float(scheduled_hour),
        "day_of_week": float(scheduled_on.day_of_week),
        "is_weekend": int(scheduled_on.day_of_week >= 5),
        "ctot_present": int(ctot is not None),
        "ctot_slack_min": (ctot - cutoff).total_seconds() / 60 if ctot is not None else np.nan,
        "ctot_delta_min": (
            (ctot - scheduled_off).total_seconds() / 60 if ctot is not None else np.nan
        ),
        "on_block_recorded": int(on_block_recorded),
        "on_block_delay_min": on_block_delay_min,
        "minutes_since_on_block": minutes_since_on_block,
        "completed_count": float(completed_count),
        "progress_ratio": float(progress_ratio),
        "overdue_count": float(overdue_count),
        "overdue_planned_min": float(overdue_planned_min),
        "remaining_planned_min": float(remaining_planned_min),
        "slack_min": float(slack_min),
        "max_delay_so_far": float(max_delay_so_far),
        "sum_delay_so_far": float(sum_delay_so_far),
        "mean_delay_so_far": float(mean_delay_so_far),
        "last_completed_delay": float(last_completed_delay),
        "is_remote": int(bool(turnaround.get("is_remote", False))),
        "deicing": int(bool(turnaround.get("deicing", False))),
        "is_widebody": int(bool(turnaround.get("wide", False))),
        "airline": airline,
        "aircraft_type": aircraft_type,
        "stand_id": stand_id,
        "pier": pier,
        "current_milestone": current_milestone,
        "last_completed_milestone": last_completed_milestone,
        # Keep the cyclical encoding in the model input; they are stronger
        # than a raw integer hour for tree and linear models alike.
        "hour_sin": hour_sin,
        "hour_cos": hour_cos,
    }
    return features




def build_training_frame(
    dataset: TurnaroundDataset,
    horizon_min: int = PREDICTION_HORIZON_MIN,
) -> pd.DataFrame:
    """Create one labelled feature row per turnaround at a fixed cutoff."""

    by_id = {row["turnaround_id"]: row for row in dataset.turnarounds.to_dict("records")}
    grouped = {
        key: frame.to_dict("records") for key, frame in dataset.milestones.groupby("turnaround_id")
    }
    rows: list[dict[str, Any]] = []
    for turnaround_id, turnaround in by_id.items():
        scheduled_off = _as_timestamp(turnaround["scheduled_off_block"])
        if scheduled_off is None:
            continue
        cutoff = scheduled_off - timedelta(minutes=horizon_min)
        features = extract_features(turnaround, grouped.get(turnaround_id, []), cutoff)
        features["turnaround_id"] = turnaround_id
        features["flight_key"] = turnaround.get("flight_key")
        features["flight_date"] = turnaround.get("flight_date")
        features["scheduled_off_block"] = scheduled_off
        features["actual_off_block"] = _as_timestamp(turnaround.get("actual_off_block"))
        features["off_block_delay_min"] = float(turnaround.get("off_block_delay_min", 0))
        features["late"] = int(
            features["off_block_delay_min"] >= LABEL_THRESHOLD_MIN
        )
        rows.append(features)

    frame = pd.DataFrame(rows)
    for column in FEATURE_COLUMNS:
        if column not in frame:
            frame[column] = np.nan
    return frame


def split_by_time(
    frame: pd.DataFrame,
    test_fraction: float = 0.20,
    validation_fraction: float = 0.15,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Split by flight date so later days never leak into earlier training."""

    if test_fraction <= 0 or validation_fraction <= 0:
        raise ValueError("test_fraction and validation_fraction must be positive")
    if test_fraction + validation_fraction >= 1:
        raise ValueError("test_fraction + validation_fraction must be < 1")

    dated = frame.copy()
    dated["flight_date"] = pd.to_datetime(dated["flight_date"]).dt.date
    dates = np.array(sorted(dated["flight_date"].unique()))
    if len(dates) < 10:
        raise ValueError("at least 10 distinct flight dates are required")

    test_count = max(1, int(round(len(dates) * test_fraction)))
    validation_count = max(1, int(round(len(dates) * validation_fraction)))
    train_end = len(dates) - test_count - validation_count
    if train_end < 1:
        raise ValueError("not enough dates for train/validation/test split")

    train_dates = set(dates[:train_end])
    validation_dates = set(dates[train_end : train_end + validation_count])
    test_dates = set(dates[train_end + validation_count :])
    train = dated[dated["flight_date"].isin(train_dates)].copy()
    validation = dated[dated["flight_date"].isin(validation_dates)].copy()
    test = dated[dated["flight_date"].isin(test_dates)].copy()
    return train, validation, test


def feature_frame(frame: pd.DataFrame) -> pd.DataFrame:
    return frame.loc[:, list(FEATURE_COLUMNS)].copy()
