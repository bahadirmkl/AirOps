from __future__ import annotations

import numpy as np
import pandas as pd

from aeroops_ml.config import DRIFT_MIN_LABELS, DRIFT_PSI_WATCH
from aeroops_ml.data import generate_dataset
from aeroops_ml.features import (
    CATEGORICAL_FEATURES,
    FEATURE_COLUMNS,
    NUMERIC_FEATURES,
    build_training_frame,
    split_by_time,
)
from aeroops_ml.monitoring import DriftMonitor, build_reference_profile


def _reference() -> tuple[pd.DataFrame, pd.DataFrame, np.ndarray, dict]:
    dataset = generate_dataset(days=30, flights_per_day=45, seed=77)
    frame = build_training_frame(dataset)
    train, validation, _test = split_by_time(frame)
    # Stand-in for the served ensemble's validation probabilities: a spread of
    # scores that is roughly, but not perfectly, aligned with the label. The
    # drift maths needs a real distribution, not a model.
    rng = np.random.default_rng(7)
    y = validation["late"].to_numpy()
    scores = np.clip(0.12 + 0.35 * y + rng.normal(0.0, 0.05, len(y)), 0.01, 0.99)
    reference = build_reference_profile(train, scores, y)
    return train, validation, scores, reference


def _features(row: pd.Series) -> dict:
    return {column: row[column] for column in FEATURE_COLUMNS}


def test_reference_profile_covers_model_features() -> None:
    _train, _validation, _scores, reference = _reference()

    assert reference["numeric"]
    assert reference["categorical"]
    assert reference["prediction"] is not None
    assert reference["label"]["samples"] > 0
    assert set(reference["numeric"]) <= set(NUMERIC_FEATURES)
    assert set(reference["categorical"]) <= set(CATEGORICAL_FEATURES)
    for profile in reference["numeric"].values():
        assert len(profile["edges"]) + 1 == len(profile["proportions"])


def test_stable_window_reports_ok() -> None:
    train, _validation, scores, reference = _reference()
    monitor = DriftMonitor(reference, window=200)

    # A random sample of the training period draws the same marginal
    # distribution the reference was built from. (A contiguous prefix would not:
    # weather and load vary systematically over the 30 simulated days, which is
    # exactly the kind of drift the monitor is supposed to catch.)
    sample = train.sample(n=140, random_state=3)
    for index, (_position, row) in enumerate(sample.iterrows()):
        monitor.observe(_features(row), float(scores[index % len(scores)]))

    snapshot = monitor.snapshot()
    assert snapshot["window"]["observations"] == 140
    assert snapshot["window"]["sufficient"] is True
    assert snapshot["features"]["monitored"] > 20
    assert snapshot["prediction"] is not None
    assert snapshot["prediction"]["psi"] < DRIFT_PSI_WATCH
    assert snapshot["features"]["alerted"] == []
    assert snapshot["status"] == "ok"
    assert snapshot["calibration"]["status"] == "insufficient"


def test_thin_window_reports_insufficient_not_alert() -> None:
    train, _validation, _scores, reference = _reference()
    monitor = DriftMonitor(reference, window=200)

    # Three wildly shifted flights are not evidence of drift; PSI on a handful
    # of samples would scream alarm, so the monitor must stay neutral.
    for _position, row in train.head(3).iterrows():
        features = _features(row)
        features["pax"] = float(features["pax"]) * 5.0
        features["airline"] = "ZZ"
        monitor.observe(features, 0.95)

    snapshot = monitor.snapshot()
    assert snapshot["window"]["sufficient"] is False
    assert snapshot["status"] == "ok"
    assert snapshot["features"]["alerted"] == []
    assert all(item["status"] == "insufficient" for item in snapshot["features"]["top"])


def test_shifted_features_and_scores_alert() -> None:
    train, _validation, _scores, reference = _reference()
    monitor = DriftMonitor(reference, window=200)

    for _position, row in train.sample(n=120, random_state=5).iterrows():
        features = _features(row)
        # Simulate a genuinely different operating regime: far heavier pax and
        # bag load, a much worse weather score and an unknown airline code.
        features["pax"] = float(features["pax"]) * 3.0
        features["bags"] = float(features["bags"]) * 3.0
        features["weather_score"] = 0.95
        features["visibility_km"] = 1.0
        features["airline"] = "ZZ"
        monitor.observe(features, 0.85)

    snapshot = monitor.snapshot()
    assert snapshot["status"] == "alert"
    assert snapshot["prediction"]["psi"] >= DRIFT_PSI_WATCH
    alerted = set(snapshot["features"]["alerted"])
    watched = set(snapshot["features"]["watched"])
    assert {"pax", "bags", "weather_score"} & (alerted | watched)
    assert "airline" in (alerted | watched)


def test_calibration_tracking_waits_for_labels_then_alerts() -> None:
    train, _validation, _scores, reference = _reference()
    monitor = DriftMonitor(reference, window=400)
    sample = train.sample(n=DRIFT_MIN_LABELS + 10, random_state=11)

    for index, (_position, row) in enumerate(sample.iterrows()):
        monitor.observe(_features(row), 0.75, turnaround_id=f"T-{index}")
    # Below the label floor, calibration must stay neutral instead of alerting.
    for index in range(5):
        monitor.observe_outcome(f"T-{index}", late=False)

    snapshot = monitor.snapshot()
    assert snapshot["calibration"]["matured"] == 5
    assert snapshot["calibration"]["status"] == "insufficient"

    for index in range(5, DRIFT_MIN_LABELS + 10):
        monitor.observe_outcome(f"T-{index}", late=False)
    snapshot = monitor.snapshot()
    assert snapshot["calibration"]["matured"] == DRIFT_MIN_LABELS + 10
    assert snapshot["calibration"]["late_rate"] == 0.0
    assert snapshot["calibration"]["brier"] > 0.5
    assert snapshot["calibration"]["status"] == "alert"
    assert snapshot["status"] == "alert"


def test_unmatched_outcomes_are_counted_separately() -> None:
    _train, _validation, _scores, reference = _reference()
    monitor = DriftMonitor(reference, window=50)

    result = monitor.observe_outcome("unknown-turnaround", late=True)
    assert result["matched"] is False
    snapshot = monitor.snapshot()
    assert snapshot["window"]["unmatched_outcomes"] == 1
    assert snapshot["window"]["matured_outcomes"] == 0
