from __future__ import annotations

from datetime import timedelta

import numpy as np
import pandas as pd

from aeroops_ml.data import generate_dataset
from aeroops_ml.features import (
    FEATURE_COLUMNS,
    build_training_frame,
    extract_features,
    split_by_time,
)


def _sample(dataset, index: int = 0):
    turnaround = dataset.turnarounds.iloc[index].to_dict()
    milestones = dataset.milestones[
        dataset.milestones["turnaround_id"] == turnaround["turnaround_id"]
    ].to_dict("records")
    cutoff = pd.Timestamp(turnaround["scheduled_off_block"]) - timedelta(minutes=30)
    return turnaround, milestones, cutoff


def test_future_actuals_do_not_change_features() -> None:
    dataset = generate_dataset(days=20, flights_per_day=30, seed=11)
    turnaround, milestones, cutoff = _sample(dataset)
    before = extract_features(turnaround, milestones, cutoff)

    mutated = [dict(milestone) for milestone in milestones]
    for milestone in mutated:
        actual_end = milestone.get("actual_end")
        if actual_end is not None and not pd.isna(actual_end) and pd.Timestamp(actual_end) > cutoff:
            milestone["actual_end"] = pd.Timestamp(actual_end) + pd.Timedelta(hours=2)

    mutated_turnaround = dict(turnaround)
    mutated_turnaround["actual_off_block"] = pd.Timestamp(
        turnaround["actual_off_block"]
    ) + pd.Timedelta(hours=2)
    after = extract_features(mutated_turnaround, mutated, cutoff)

    for column in FEATURE_COLUMNS:
        left, right = before[column], after[column]
        if isinstance(left, str) or isinstance(right, str):
            assert left == right, column
        else:
            assert np.isclose(float(left), float(right), equal_nan=True), column


def test_training_frame_contains_no_outcome_leakage() -> None:
    dataset = generate_dataset(days=25, flights_per_day=35, seed=12)
    frame = build_training_frame(dataset)

    assert len(frame) == len(dataset.turnarounds)
    assert "late" in frame.columns
    assert "off_block_delay_min" in frame.columns
    assert "actual_off_block" not in FEATURE_COLUMNS
    assert "late" not in FEATURE_COLUMNS
    assert "off_block_delay_min" not in FEATURE_COLUMNS
    assert set(FEATURE_COLUMNS).issubset(frame.columns)
    assert frame["late"].isin([0, 1]).all()


def test_time_split_is_chronological() -> None:
    dataset = generate_dataset(days=40, flights_per_day=35, seed=13)
    frame = build_training_frame(dataset)
    train, validation, test = split_by_time(frame)

    train_dates = pd.to_datetime(train["flight_date"])
    validation_dates = pd.to_datetime(validation["flight_date"])
    test_dates = pd.to_datetime(test["flight_date"])

    assert train_dates.max() < validation_dates.min()
    assert validation_dates.max() < test_dates.min()
    assert len(train) > len(validation) > 0
    assert len(test) > 0
