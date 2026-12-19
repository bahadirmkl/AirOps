from __future__ import annotations

import numpy as np

from aeroops_ml.config import LABEL_THRESHOLD_MIN, MILESTONE_CODES
from aeroops_ml.data import generate_dataset


def test_generation_is_reproducible() -> None:
    first = generate_dataset(days=20, flights_per_day=30, seed=42)
    second = generate_dataset(days=20, flights_per_day=30, seed=42)

    assert first.summary() == second.summary()
    assert (
        first.turnarounds["turnaround_id"].tolist()
        == second.turnarounds["turnaround_id"].tolist()
    )
    assert np.allclose(
        first.turnarounds["off_block_delay_min"].to_numpy(),
        second.turnarounds["off_block_delay_min"].to_numpy(),
    )


def test_label_and_milestone_contract() -> None:
    dataset = generate_dataset(days=30, flights_per_day=40, seed=7)
    frame = dataset.turnarounds
    milestones = dataset.milestones

    assert not frame.empty
    assert set(milestones["code"]) == set(MILESTONE_CODES)
    assert (milestones.groupby("turnaround_id").size() == len(MILESTONE_CODES)).all()
    assert (frame["scheduled_off_block"] > frame["scheduled_on_block"]).all()
    assert (frame["actual_off_block"] >= frame["actual_on_block"]).all()
    assert frame["late"].isin([0, 1]).all()
    assert (
        frame["late"] == (frame["off_block_delay_min"] >= LABEL_THRESHOLD_MIN).astype(int)
    ).all()

    late_rate = float(frame["late"].mean())
    assert 0.05 <= late_rate <= 0.60, late_rate

    required = [
        "airline",
        "aircraft_type",
        "stand_id",
        "pax",
        "seats",
        "scheduled_on_block",
        "scheduled_off_block",
        "actual_on_block",
        "actual_off_block",
        "active_turnarounds_at_cutoff",
    ]
    assert frame[required].notna().all().all()
