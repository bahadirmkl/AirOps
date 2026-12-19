from __future__ import annotations

from dataclasses import replace

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from aeroops_ml.data import TurnaroundDataset, generate_dataset
from aeroops_ml.modeling import ModelBundle, train_and_save
from aeroops_ml.service import create_app


def _iso(value) -> str | None:
    if value is None or pd.isna(value):
        return None
    return pd.Timestamp(value).isoformat()


def _payload(dataset: TurnaroundDataset) -> dict:
    row = dataset.turnarounds.iloc[0]
    milestones = dataset.milestones[
        dataset.milestones["turnaround_id"] == row["turnaround_id"]
    ].sort_values("sequence")
    return {
        "turnaround_id": row["turnaround_id"],
        "flight_key": row["flight_key"],
        "airline": row["airline"],
        "aircraft_type": row["aircraft_type"],
        "stand_id": row["stand_id"],
        "pier": row["pier"],
        "is_remote": bool(row["is_remote"]),
        "wide": bool(row["wide"]),
        "pax": int(row["pax"]),
        "bags": int(row["bags"]),
        "seats": int(row["seats"]),
        "deicing": bool(row["deicing"]),
        "weather_score": float(row["weather_score"]),
        "wind_kt": float(row["wind_kt"]),
        "visibility_km": float(row["visibility_km"]),
        "temperature_c": float(row["temperature_c"]),
        "scheduled_on_block": _iso(row["scheduled_on_block"]),
        "scheduled_off_block": _iso(row["scheduled_off_block"]),
        "actual_on_block": _iso(row["actual_on_block"]),
        "taxi_out_min": int(row["taxi_out_min"]),
        "ctot": _iso(row["ctot"]),
        "active_turnarounds_at_cutoff": int(row["active_turnarounds_at_cutoff"]),
        "prediction_time": _iso(
            pd.Timestamp(row["scheduled_off_block"]) - pd.Timedelta(minutes=30)
        ),
        "milestones": [
            {
                "code": milestone["code"],
                "sequence": int(milestone["sequence"]),
                "planned_start": _iso(milestone["planned_start"]),
                "planned_end": _iso(milestone["planned_end"]),
                "actual_start": _iso(milestone["actual_start"]),
                "actual_end": _iso(milestone["actual_end"]),
            }
            for milestone in milestones.to_dict("records")
        ],
    }


@pytest.fixture(scope="module")
def trained_bundle(tmp_path_factory) -> ModelBundle:
    dataset = generate_dataset(days=30, flights_per_day=45, seed=101)
    root = tmp_path_factory.mktemp("service")
    return train_and_save(
        dataset,
        artifact_dir=root / "artifacts",
        report_dir=root / "reports",
        seed=101,
    )


@pytest.fixture(scope="module")
def dataset() -> TurnaroundDataset:
    return generate_dataset(days=30, flights_per_day=45, seed=101)


def test_health_and_prediction(trained_bundle: ModelBundle, dataset: TurnaroundDataset) -> None:
    client = TestClient(create_app(bundle=trained_bundle))

    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["model_loaded"] is True
    assert health.json()["default_policy"] == "cost_optimal"
    assert health.json()["calibration_method"] in {"sigmoid", "isotonic"}

    response = client.post("/predict", json=_payload(dataset))
    assert response.status_code == 200, response.text
    body = response.json()
    assert 0 <= body["risk_score"] <= 1
    assert 0 <= body["raw_risk_score"] <= 1
    assert body["calibrated"] is True
    assert body["policy"] == "cost_optimal"
    assert body["risk_band"] in {"low", "medium", "high"}
    assert len(body["top_factors"]) <= 5
    assert body["disclaimer"]


def test_policy_selection_and_metadata(
    trained_bundle: ModelBundle, dataset: TurnaroundDataset
) -> None:
    client = TestClient(create_app(bundle=trained_bundle))

    high_recall = client.post("/predict?policy=high_recall", json=_payload(dataset))
    assert high_recall.status_code == 200, high_recall.text
    body = high_recall.json()
    assert body["policy"] == "high_recall"
    assert body["threshold"] == pytest.approx(
        trained_bundle.thresholds["high_recall"], abs=1e-4
    )
    assert 0.0 < body["threshold"] < 1.0
    assert any(
        body["threshold"] == pytest.approx(value, abs=1e-4)
        for value in trained_bundle.thresholds.values()
    )

    unknown = client.post("/predict?policy=nonexistent", json=_payload(dataset))
    assert unknown.status_code == 422

    metadata = client.get("/metadata")
    assert metadata.status_code == 200
    payload = metadata.json()
    assert payload["default_policy"] == "cost_optimal"
    assert set(payload["threshold_policies"]["available"]) == {
        "cost_optimal",
        "high_recall",
        "balanced",
    }
    assert payload["calibration"]["method"] in {"sigmoid", "isotonic"}
    assert 0.0 <= payload["calibration"]["brier_calibrated_test"] <= 1.0


def test_drift_monitoring_and_outcome_flow(
    trained_bundle: ModelBundle, dataset: TurnaroundDataset
) -> None:
    client = TestClient(create_app(bundle=trained_bundle))
    payload = _payload(dataset)

    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["monitoring"] is True

    assert client.post("/predict", json=payload).status_code == 200
    drift = client.get("/drift")
    assert drift.status_code == 200
    body = drift.json()
    assert body["window"]["observations"] == 1
    assert body["window"]["pending_outcomes"] == 1
    assert body["calibration"]["status"] == "insufficient"
    assert body["reference"]["monitored_features"] > 0

    outcome = client.post(
        "/outcome",
        json={
            "turnaround_id": payload["turnaround_id"],
            "actual_off_block": payload["scheduled_off_block"],
            "scheduled_off_block": payload["scheduled_off_block"],
        },
    )
    assert outcome.status_code == 200, outcome.text
    outcome_body = outcome.json()
    assert outcome_body["matched_prediction"] is True
    assert outcome_body["late"] is False
    assert outcome_body["matured_outcomes"] == 1

    after = client.get("/drift").json()
    assert after["window"]["matured_outcomes"] == 1
    assert after["window"]["pending_outcomes"] == 0
    assert after["calibration"]["matured"] == 1
    assert after["calibration"]["late_rate"] == 0.0

    late = client.post(
        "/outcome",
        json={
            "turnaround_id": "unknown-turnaround",
            "actual_off_block": payload["scheduled_off_block"],
            "late": True,
        },
    )
    assert late.status_code == 200
    assert late.json()["matched_prediction"] is False


def test_drift_endpoints_require_reference_profile(
    trained_bundle: ModelBundle, dataset: TurnaroundDataset
) -> None:
    legacy = replace(trained_bundle, reference_profile=None)
    client = TestClient(create_app(bundle=legacy))

    assert client.get("/health").json()["monitoring"] is False
    assert client.get("/drift").status_code == 503
    response = client.post(
        "/outcome",
        json={"turnaround_id": "x", "actual_off_block": "2026-10-27T12:00:00Z", "late": True},
    )
    assert response.status_code == 503


def test_prediction_time_after_off_block_is_rejected(
    trained_bundle: ModelBundle, dataset: TurnaroundDataset
) -> None:
    client = TestClient(create_app(bundle=trained_bundle))
    payload = _payload(dataset)
    payload["prediction_time"] = payload["scheduled_off_block"]
    response = client.post("/predict", json=payload)
    assert response.status_code == 422


def test_missing_model_returns_service_unavailable(
    tmp_path, dataset: TurnaroundDataset
) -> None:
    client = TestClient(create_app(model_path=tmp_path / "missing.joblib"))
    response = client.post("/predict", json=_payload(dataset))
    assert response.status_code == 503
