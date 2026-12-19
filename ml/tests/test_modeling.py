from __future__ import annotations

import numpy as np

from aeroops_ml.data import generate_dataset
from aeroops_ml.features import build_training_frame
from aeroops_ml.modeling import (
    expected_calibration_error,
    reliability_table,
    train_and_save,
)

POLICIES = {"cost_optimal", "high_recall", "balanced"}


def test_training_writes_artifacts_and_metrics(tmp_path) -> None:
    dataset = generate_dataset(days=30, flights_per_day=45, seed=99)
    artifact_dir = tmp_path / "artifacts"
    report_dir = tmp_path / "reports"

    bundle = train_and_save(
        dataset,
        artifact_dir=artifact_dir,
        report_dir=report_dir,
        seed=99,
    )

    assert (artifact_dir / "model.joblib").exists()
    assert (artifact_dir / "training_frame.csv").exists()
    assert (report_dir / "metrics.json").exists()
    assert (report_dir / "model_card.md").exists()
    assert (report_dir / "reliability.csv").exists()
    assert 0.0 < bundle.threshold < 1.0
    assert bundle.metrics["selected"]["test"]["n"] > 0
    # Ranking metrics are read from raw scores; calibration does not change
    # ranking (a monotone calibrator cannot), and isotonic ties can only lower
    # average precision, so the raw score is the honest ranking evidence.
    assert bundle.metrics["selected"]["raw_test"]["pr_auc"] > 0.5
    assert 0.0 <= bundle.metrics["selected"]["raw_test"]["pr_auc"] <= 1.0
    assert bundle.feature_importance

    frame = build_training_frame(dataset)
    scores = bundle.predict_proba(frame.head(3))
    assert len(scores) == 3
    assert ((scores >= 0) & (scores <= 1)).all()

    explanations = bundle.explain(frame.iloc[0].to_dict(), top_k=3)
    assert len(explanations) == 3
    assert all(item["direction"] in {"increases_risk", "decreases_risk"} for item in explanations)


def test_calibration_and_threshold_policies(tmp_path) -> None:
    dataset = generate_dataset(days=30, flights_per_day=45, seed=99)
    bundle = train_and_save(
        dataset,
        artifact_dir=tmp_path / "artifacts",
        report_dir=tmp_path / "reports",
        seed=99,
    )

    assert bundle.calibration_method in {"sigmoid", "isotonic"}
    assert bundle.raw_pipeline is not None
    assert bundle.default_policy == "cost_optimal"
    assert set(bundle.thresholds) == POLICIES
    assert all(0.0 < threshold < 1.0 for threshold in bundle.thresholds.values())

    validation = bundle.metrics["policies"]["validation"]["policies"]
    test = bundle.metrics["policies"]["test"]["policies"]
    assert set(validation) == POLICIES
    assert set(test) == POLICIES
    # The high_recall policy must honor its floor on the data it was selected on.
    assert validation["high_recall"]["recall"] >= validation["high_recall"]["params"][
        "recall_floor"
    ]
    # The cost-optimal point may not exceed the escalation capacity cap.
    cost_policy = validation["cost_optimal"]
    assert cost_policy["alert_rate"] <= cost_policy["params"]["max_alert_rate"]
    assert cost_policy["alert_rate"] > 0.0

    calibration = bundle.metrics["calibration"]
    assert calibration["method"] == bundle.calibration_method
    assert calibration["reliability_test"]
    for key in ("brier_raw_test", "brier_calibrated_test", "ece_raw_test", "ece_calibrated_test"):
        assert 0.0 <= calibration[key] <= 1.0

    # Serving scores are probabilities from the calibrated ensemble; raw scores
    # come from the uncalibrated refit used for ranking and explanations.
    frame = build_training_frame(dataset).head(120)
    raw = bundle.raw_predict_proba(frame)
    calibrated = bundle.predict_proba(frame)
    assert ((raw >= 0) & (raw <= 1)).all()
    assert ((calibrated >= 0) & (calibrated <= 1)).all()


def test_calibration_error_rewards_truthful_scores() -> None:
    y = np.array([0, 0, 1, 1])
    truthful = np.array([0.02, 0.02, 0.98, 0.98])
    overconfident = np.array([0.02, 0.02, 0.20, 0.20])
    assert expected_calibration_error(y, truthful) < 0.021
    assert expected_calibration_error(y, overconfident) > 0.4
    rows, ece = reliability_table(y, truthful, bins=2)
    assert len(rows) == 2
    assert ece == expected_calibration_error(y, truthful, bins=2)
