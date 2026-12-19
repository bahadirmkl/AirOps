"""Drift and calibration monitoring for the served turnaround risk model.

Two questions are answered here, and they need different evidence:

1. **Did the inputs move?** Feature and prediction distributions in the live
   window are compared with a reference profile captured at training time
   (quantile bins, category shares and the validation probability histogram).
   The population stability index (PSI) is the headline number; a standardized
   mean shift catches quiet mean moves that PSI can miss.
2. **Are the probabilities still honest?** Off-block outcomes mature later, so
   calibration is tracked on matured labels only, with Brier score and ECE
   against the reference values.

PSI is not meaningful on a handful of samples — three observations can produce a
"drift" of tens of points from one category mismatch. Until a minimum window and
a minimum per-feature sample count accumulate, statuses stay ``insufficient``
(neutral) and never raise an alert on thin evidence.

The monitor is intentionally in-memory and bounded: this is a prototype feed
monitor, not a durable observability store. Snapshots are exposed through the
API and the dashboard chip.
"""

from __future__ import annotations

import math
from collections import Counter, deque
from collections.abc import Iterable, Mapping
from datetime import UTC, datetime
from typing import Any

import numpy as np
import pandas as pd

from .config import (
    DRIFT_BRIER_MULTIPLIER,
    DRIFT_ECE_ALERT,
    DRIFT_MEAN_SHIFT_WATCH,
    DRIFT_MIN_FEATURE_SAMPLES,
    DRIFT_MIN_LABELS,
    DRIFT_MIN_OBSERVATIONS,
    DRIFT_PENDING_LIMIT,
    DRIFT_PSI_ALERT,
    DRIFT_PSI_WATCH,
    DRIFT_REFERENCE_QUANTILES,
    DRIFT_TOP_CATEGORIES,
    DRIFT_TOP_FEATURES,
    DRIFT_WINDOW,
    LABEL_THRESHOLD_MIN,
)
from .features import CATEGORICAL_FEATURES, FEATURE_COLUMNS, NUMERIC_FEATURES
from .metrics import brier_score, expected_calibration_error

SEVERITY: dict[str, int] = {"ok": 0, "insufficient": 0, "watch": 1, "alert": 2}

DISCLAIMER = (
    "Synthetic-data prototype monitor; PSI and calibration status are decision "
    "support signals, not production alerting."
)


def _worst(*statuses: str) -> str:
    return max(statuses, key=lambda status: SEVERITY.get(status, 0), default="ok")


def _psi(
    reference: Iterable[float],
    observed: Iterable[float],
    *,
    epsilon: float = 1e-6,
) -> float:
    """Population stability index between two proportion vectors."""

    ref = np.clip(np.asarray(list(reference), dtype=float), epsilon, None)
    obs = np.clip(np.asarray(list(observed), dtype=float), epsilon, None)
    ref = ref / ref.sum()
    obs = obs / obs.sum()
    return float(np.sum((obs - ref) * np.log(obs / ref)))


def _histogram(values: np.ndarray, edges: np.ndarray) -> np.ndarray:
    """Proportions over ``(-inf, e0, ..., eN, +inf)`` bins."""

    bounds = np.concatenate([[-np.inf], np.asarray(edges, dtype=float), [np.inf]])
    counts, _ = np.histogram(values, bins=bounds)
    total = counts.sum()
    if total == 0:
        return np.full(len(bounds) - 1, 1.0 / (len(bounds) - 1))
    return counts / total


def _numeric_profile(series: pd.Series) -> dict[str, Any] | None:
    values = pd.to_numeric(series, errors="coerce").to_numpy(dtype=float)
    finite = values[~np.isnan(values)]
    missing_rate = 1.0 - (len(finite) / max(len(values), 1))
    if len(finite) < 20:
        return None
    edges = np.unique(np.quantile(finite, DRIFT_REFERENCE_QUANTILES))
    if len(edges) < 3 or float(np.nanstd(finite)) == 0.0:
        return None
    return {
        "edges": [float(edge) for edge in edges],
        "proportions": [float(value) for value in _histogram(finite, edges)],
        "mean": float(np.mean(finite)),
        "std": float(np.std(finite)),
        "missing_rate": round(float(missing_rate), 4),
    }


def _categorical_profile(series: pd.Series) -> dict[str, Any] | None:
    values = series.astype("string").fillna("UNKNOWN").astype(str)
    if len(values) < 20:
        return None
    counts = values.value_counts(normalize=True)
    top = counts.head(DRIFT_TOP_CATEGORIES)
    share = {str(key): float(value) for key, value in top.items()}
    other = max(0.0, 1.0 - sum(share.values()))
    return {"share": share, "other": other}


def build_reference_profile(
    frame: pd.DataFrame,
    prediction_scores: Iterable[float],
    y_true: Iterable[int],
) -> dict[str, Any]:
    """Capture the training-time reference used by the drift monitor.

    ``prediction_scores`` must be out-of-sample probabilities from the model
    that is actually served (here: the validation period, scored by the
    calibration-selected ensemble), so the prediction histogram and the
    calibration baseline describe the served model rather than a training fit.
    """

    scores = np.asarray(list(prediction_scores), dtype=float)
    y = np.asarray(list(y_true), dtype=int)
    numeric: dict[str, Any] = {}
    categorical: dict[str, Any] = {}
    skipped: list[str] = []

    for feature in NUMERIC_FEATURES:
        if feature not in frame:
            skipped.append(feature)
            continue
        profile = _numeric_profile(frame[feature])
        if profile is None:
            skipped.append(feature)
        else:
            numeric[feature] = profile

    for feature in CATEGORICAL_FEATURES:
        if feature not in frame:
            skipped.append(feature)
            continue
        profile = _categorical_profile(frame[feature])
        if profile is None:
            skipped.append(feature)
        else:
            categorical[feature] = profile

    prediction = _numeric_profile(pd.Series(scores))
    label: dict[str, Any] | None = None
    if len(y) > 0:
        label = {
            "threshold_min": LABEL_THRESHOLD_MIN,
            "samples": int(len(y)),
            "late_rate": float(np.mean(y)),
            "brier": brier_score(y, scores),
            "ece": expected_calibration_error(y, scores),
        }

    return {
        "built_at": datetime.now(UTC).isoformat(),
        "feature_count": len(numeric) + len(categorical),
        "skipped_features": skipped,
        "quantiles": [float(value) for value in DRIFT_REFERENCE_QUANTILES],
        "numeric": numeric,
        "categorical": categorical,
        "prediction": prediction,
        "label": label,
    }


def summarize_reference_policy(reference: Mapping[str, Any]) -> dict[str, Any]:
    """Compact, report-ready view of the reference profile."""

    label = reference.get("label") or {}
    return {
        "reference_built_at": reference.get("built_at"),
        "monitored_features": int(reference.get("feature_count", 0)),
        "skipped_features": list(reference.get("skipped_features", [])),
        "window": DRIFT_WINDOW,
        "min_observations": DRIFT_MIN_OBSERVATIONS,
        "min_feature_samples": DRIFT_MIN_FEATURE_SAMPLES,
        "min_labels": DRIFT_MIN_LABELS,
        "psi_watch": DRIFT_PSI_WATCH,
        "psi_alert": DRIFT_PSI_ALERT,
        "reference_late_rate": label.get("late_rate"),
        "reference_brier": label.get("brier"),
        "reference_ece": label.get("ece"),
    }


class DriftMonitor:
    """Rolling feature/prediction drift and matured-label calibration tracker."""

    def __init__(
        self,
        reference: Mapping[str, Any],
        *,
        window: int = DRIFT_WINDOW,
        pending_limit: int = DRIFT_PENDING_LIMIT,
    ) -> None:
        self.reference = dict(reference)
        self.window = int(window)
        self.pending_limit = int(pending_limit)
        self._observations: deque[dict[str, Any]] = deque(maxlen=self.window)
        self._outcomes: deque[dict[str, Any]] = deque(maxlen=self.window)
        self._pending: dict[str, dict[str, Any]] = {}
        self._pending_order: deque[str] = deque()
        self._totals: Counter[str] = Counter()

    # -- ingestion -------------------------------------------------------
    def observe(
        self,
        features: Mapping[str, Any],
        score: float,
        *,
        turnaround_id: str | None = None,
        model_version: str | None = None,
        timestamp: datetime | None = None,
    ) -> None:
        observed_at = timestamp or datetime.now(UTC)
        self._observations.append(
            {
                "features": dict(features),
                "score": float(score),
                "model_version": model_version,
                "observed_at": observed_at.isoformat(),
            }
        )
        self._totals["observations"] += 1
        if turnaround_id:
            self._remember_prediction(turnaround_id, float(score), model_version, observed_at)

    def _remember_prediction(
        self,
        turnaround_id: str,
        score: float,
        model_version: str | None,
        observed_at: datetime,
    ) -> None:
        if turnaround_id not in self._pending:
            self._pending_order.append(turnaround_id)
        self._pending[turnaround_id] = {
            "score": score,
            "model_version": model_version,
            "observed_at": observed_at.isoformat(),
        }
        while len(self._pending_order) > self.pending_limit:
            stale = self._pending_order.popleft()
            self._pending.pop(stale, None)

    def observe_outcome(
        self,
        turnaround_id: str,
        late: bool,
        *,
        observed_at: datetime | None = None,
    ) -> dict[str, Any]:
        prediction = self._pending.pop(turnaround_id, None)
        self._totals["outcomes"] += 1
        if prediction is None:
            self._totals["unmatched_outcomes"] += 1
            return {"matched": False, "matured": len(self._outcomes)}
        self._outcomes.append(
            {
                "turnaround_id": turnaround_id,
                "late": int(bool(late)),
                "score": float(prediction["score"]),
                "model_version": prediction.get("model_version"),
                "predicted_at": prediction.get("observed_at"),
                "observed_at": (observed_at or datetime.now(UTC)).isoformat(),
            }
        )
        return {"matched": True, "matured": len(self._outcomes)}

    # -- reporting -------------------------------------------------------
    def _feature_reports(
        self,
        observations: list[dict[str, Any]],
        *,
        sufficient: bool,
    ) -> list[dict[str, Any]]:
        reports: list[dict[str, Any]] = []
        for feature, profile in self.reference.get("numeric", {}).items():
            values = pd.to_numeric(
                pd.Series([item["features"].get(feature) for item in observations]),
                errors="coerce",
            ).to_numpy(dtype=float)
            finite = values[~np.isnan(values)]
            if len(finite) < DRIFT_MIN_FEATURE_SAMPLES:
                continue
            observed = _histogram(finite, np.asarray(profile["edges"], dtype=float))
            psi = _psi(profile["proportions"], observed)
            std = profile.get("std") or 1.0
            shift = (float(np.mean(finite)) - float(profile["mean"])) / (std or 1.0)
            status = "insufficient"
            if sufficient:
                status = "ok"
                if psi >= DRIFT_PSI_ALERT:
                    status = "alert"
                elif psi >= DRIFT_PSI_WATCH or abs(shift) >= DRIFT_MEAN_SHIFT_WATCH:
                    status = "watch"
            reports.append(
                {
                    "feature": feature,
                    "kind": "numeric",
                    "samples": int(len(finite)),
                    "psi": round(psi, 4),
                    "mean_shift_sigma": round(float(shift), 3),
                    "window_mean": round(float(np.mean(finite)), 4),
                    "reference_mean": round(float(profile["mean"]), 4),
                    "status": status,
                }
            )

        for feature, profile in self.reference.get("categorical", {}).items():
            values = (
                pd.Series([item["features"].get(feature) for item in observations])
                .astype("string")
                .fillna("UNKNOWN")
                .astype(str)
            )
            if len(values) < DRIFT_MIN_FEATURE_SAMPLES:
                continue
            counts = Counter(values)
            total = sum(counts.values())
            share_map = profile.get("share", {})
            observed_shares = [counts.get(key, 0) / total for key in share_map]
            matched = sum(observed_shares)
            observed_shares.append(max(0.0, 1.0 - matched))
            reference_shares = list(share_map.values()) + [float(profile.get("other", 0.0))]
            psi = _psi(reference_shares, observed_shares)
            status = "insufficient"
            if sufficient:
                if psi >= DRIFT_PSI_ALERT:
                    status = "alert"
                elif psi >= DRIFT_PSI_WATCH:
                    status = "watch"
                else:
                    status = "ok"
            top_category = counts.most_common(1)[0][0] if counts else None
            reports.append(
                {
                    "feature": feature,
                    "kind": "categorical",
                    "samples": int(total),
                    "psi": round(psi, 4),
                    "mean_shift_sigma": None,
                    "top_category": top_category,
                    "status": status,
                }
            )
        return reports

    def _prediction_report(
        self,
        observations: list[dict[str, Any]],
        *,
        sufficient: bool,
    ) -> dict[str, Any] | None:
        profile = self.reference.get("prediction")
        if len(observations) < DRIFT_MIN_FEATURE_SAMPLES or not profile:
            return None
        scores = np.asarray([item["score"] for item in observations], dtype=float)
        observed = _histogram(scores, np.asarray(profile["edges"], dtype=float))
        psi = _psi(profile["proportions"], observed)
        status = "insufficient"
        if sufficient:
            if psi >= DRIFT_PSI_ALERT:
                status = "alert"
            elif psi >= DRIFT_PSI_WATCH:
                status = "watch"
            else:
                status = "ok"
        return {
            "mean": round(float(np.mean(scores)), 4),
            "reference_mean": round(float(profile["mean"]), 4),
            "psi": round(psi, 4),
            "status": status,
        }

    def _calibration_report(self) -> dict[str, Any]:
        label_reference = self.reference.get("label") or {}
        matured = list(self._outcomes)
        report: dict[str, Any] = {
            "matured": len(matured),
            "required_labels": DRIFT_MIN_LABELS,
            "reference_late_rate": label_reference.get("late_rate"),
            "reference_brier": label_reference.get("brier"),
            "reference_ece": label_reference.get("ece"),
            "status": "insufficient",
        }
        if not matured:
            return report
        y = np.asarray([item["late"] for item in matured], dtype=int)
        scores = np.asarray([item["score"] for item in matured], dtype=float)
        report["late_rate"] = round(float(np.mean(y)), 4)
        report["brier"] = round(brier_score(y, scores), 4)
        report["ece"] = round(expected_calibration_error(y, scores), 4)
        if len(matured) < DRIFT_MIN_LABELS:
            return report
        reference_brier = label_reference.get("brier")
        reference_ece = label_reference.get("ece") or 0.0
        brier_alert = (
            reference_brier is not None
            and report["brier"] > float(reference_brier) * DRIFT_BRIER_MULTIPLIER
        )
        brier_watch = (
            reference_brier is not None
            and report["brier"] > float(reference_brier) * 1.2
        )
        ece_alert = report["ece"] >= max(DRIFT_ECE_ALERT, float(reference_ece) * 2)
        ece_watch = report["ece"] >= max(DRIFT_ECE_ALERT / 2, float(reference_ece) * 1.5)
        if brier_alert or ece_alert:
            report["status"] = "alert"
        elif brier_watch or ece_watch:
            report["status"] = "watch"
        else:
            report["status"] = "ok"
        return report

    def snapshot(self) -> dict[str, Any]:
        observations = list(self._observations)
        sufficient = len(observations) >= DRIFT_MIN_OBSERVATIONS
        feature_reports = self._feature_reports(observations, sufficient=sufficient)
        feature_reports.sort(key=lambda item: item["psi"], reverse=True)
        alerted = [item["feature"] for item in feature_reports if item["status"] == "alert"]
        watched = [item["feature"] for item in feature_reports if item["status"] == "watch"]
        prediction = self._prediction_report(observations, sufficient=sufficient)
        calibration = self._calibration_report()

        statuses = ["ok"]
        if prediction:
            statuses.append(prediction["status"])
        if feature_reports:
            statuses.append(feature_reports[0]["status"])
        statuses.append(calibration["status"])

        return {
            "status": _worst(*statuses),
            "generated_at": datetime.now(UTC).isoformat(),
            "window": {
                "observations": len(observations),
                "capacity": self.window,
                "min_observations": DRIFT_MIN_OBSERVATIONS,
                "sufficient": sufficient,
                "total_observations": int(self._totals["observations"]),
                "pending_outcomes": len(self._pending),
                "matured_outcomes": len(self._outcomes),
                "unmatched_outcomes": int(self._totals["unmatched_outcomes"]),
            },
            "prediction": prediction,
            "features": {
                "monitored": len(feature_reports),
                "top": feature_reports[:DRIFT_TOP_FEATURES],
                "alerted": alerted,
                "watched": watched,
            },
            "calibration": calibration,
            "thresholds": {
                "psi_watch": DRIFT_PSI_WATCH,
                "psi_alert": DRIFT_PSI_ALERT,
                "mean_shift_watch_sigma": DRIFT_MEAN_SHIFT_WATCH,
                "ece_alert": DRIFT_ECE_ALERT,
                "brier_multiplier": DRIFT_BRIER_MULTIPLIER,
                "min_labels": DRIFT_MIN_LABELS,
                "min_observations": DRIFT_MIN_OBSERVATIONS,
                "min_feature_samples": DRIFT_MIN_FEATURE_SAMPLES,
            },
            "reference": {
                "built_at": self.reference.get("built_at"),
                "monitored_features": self.reference.get("feature_count"),
                "label": self.reference.get("label"),
            },
            "disclaimer": DISCLAIMER,
        }


def is_monitorable(features: Mapping[str, Any]) -> bool:
    """True when a feature row actually carries values the monitor can compare."""

    for feature in FEATURE_COLUMNS:
        value = features.get(feature)
        if value is None:
            continue
        try:
            if isinstance(value, float) and math.isnan(value):
                continue
        except TypeError:
            pass
        return True
    return False
