"""Train, evaluate, and explain the turnaround delay-risk model."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import joblib
import numpy as np
import pandas as pd
from sklearn.calibration import CalibratedClassifierCV
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.impute import SimpleImputer
from sklearn.inspection import permutation_importance
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import (
    average_precision_score,
    brier_score_loss,
    confusion_matrix,
    precision_recall_curve,
    precision_recall_fscore_support,
    roc_auc_score,
)
from sklearn.model_selection import TimeSeriesSplit
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, StandardScaler

from .config import (
    CALIBRATION_CV_SPLITS,
    CALIBRATION_METHODS,
    DEFAULT_ARTIFACT_DIR,
    DEFAULT_REPORT_DIR,
    DEFAULT_RISK_POLICY,
    LABEL_THRESHOLD_MIN,
    POLICY_FALSE_ALARM_COST,
    POLICY_MAX_ALERT_RATE,
    POLICY_MISS_COST,
    POLICY_RECALL_FLOOR,
    PREDICTION_HORIZON_MIN,
    RANDOM_SEED,
    RISK_POLICIES,
)
from .data import TurnaroundDataset
from .features import (
    CATEGORICAL_FEATURES,
    FEATURE_COLUMNS,
    NUMERIC_FEATURES,
    build_training_frame,
    feature_frame,
    split_by_time,
)
from .metrics import expected_calibration_error, reliability_table
from .monitoring import build_reference_profile, summarize_reference_policy


@dataclass
class ModelBundle:
    pipeline: Pipeline
    threshold: float
    reference_row: dict[str, Any]
    metadata: dict[str, Any]
    metrics: dict[str, Any]
    feature_importance: list[dict[str, Any]]
    # Eşik politikası; eski artifact'ler için geriye dönük varsayılanlar vardır
    # (load_bundle eksik alanları tamamlar).
    calibration_method: str = "none"
    thresholds: dict[str, float] = field(default_factory=dict)
    default_policy: str = DEFAULT_RISK_POLICY
    # Kalibrasyonsuz aynı mimari: ham skor karşılaştırması ve ablation
    # açıklamaları için tutulur. Servis edilen `pipeline` kalibrelidir.
    raw_pipeline: Pipeline | None = None
    # Eğitim zamanındaki özellik/olasılık referansı; servis bununla drift
    # karşılaştırması yapar. Eski artifact'lerde bulunmayabilir.
    reference_profile: dict[str, Any] | None = None

    def _raw_model(self) -> Pipeline:
        return self.raw_pipeline if self.raw_pipeline is not None else self.pipeline

    def raw_predict_proba(self, frame: pd.DataFrame) -> np.ndarray:
        return self._raw_model().predict_proba(frame.loc[:, list(FEATURE_COLUMNS)])[:, 1]

    def predict_proba(self, frame: pd.DataFrame) -> np.ndarray:
        return self.pipeline.predict_proba(frame.loc[:, list(FEATURE_COLUMNS)])[:, 1]

    def threshold_for(self, policy: str | None = None) -> float:
        name = policy or self.default_policy
        return float(self.thresholds.get(name, self.threshold))

    def explain(self, row: dict[str, Any], top_k: int = 5) -> list[dict[str, Any]]:
        """Approximate per-row contributions via ablation against a reference row.

        This is model-agnostic and cheap for a single request. It is a reason
        code, not a causal attribution; correlated features can share credit.
        """

        base_frame = pd.DataFrame([row]).loc[:, list(FEATURE_COLUMNS)]
        baseline = float(self._raw_model().predict_proba(base_frame)[0, 1])
        impacts: list[dict[str, Any]] = []
        for feature in FEATURE_COLUMNS:
            modified = base_frame.copy()
            modified.loc[:, feature] = self.reference_row.get(feature, 0.0)
            probability = float(self._raw_model().predict_proba(modified)[0, 1])
            impact = baseline - probability
            impacts.append(
                {
                    "feature": feature,
                    "impact": round(impact, 6),
                    "direction": "increases_risk" if impact >= 0 else "decreases_risk",
                    "value": _jsonable(row.get(feature)),
                }
            )
        impacts.sort(key=lambda item: abs(item["impact"]), reverse=True)
        return impacts[:top_k]


def _jsonable(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (np.integer, np.floating)):
        value = value.item()
    if isinstance(value, float) and np.isnan(value):
        return None
    if isinstance(value, (pd.Timestamp, datetime)):
        return value.isoformat()
    return value


def build_preprocessor() -> ColumnTransformer:
    numeric = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="median", keep_empty_features=True)),
            ("scaler", StandardScaler()),
        ]
    )
    categorical = Pipeline(
        steps=[
            (
                "imputer",
                SimpleImputer(strategy="constant", fill_value="UNKNOWN"),
            ),
            (
                "onehot",
                OneHotEncoder(
                    handle_unknown="ignore",
                    min_frequency=5,
                    sparse_output=False,
                ),
            ),
        ]
    )
    return ColumnTransformer(
        transformers=[
            ("numeric", numeric, list(NUMERIC_FEATURES)),
            ("categorical", categorical, list(CATEGORICAL_FEATURES)),
        ],
        remainder="drop",
        verbose_feature_names_out=False,
    )


def build_pipeline(model: Any) -> Pipeline:
    return Pipeline(
        steps=[
            ("preprocess", build_preprocessor()),
            ("model", model),
        ]
    )


def _scores(pipeline: Pipeline, frame: pd.DataFrame) -> np.ndarray:
    return pipeline.predict_proba(frame.loc[:, list(FEATURE_COLUMNS)])[:, 1]


def sorted_by_time(frame: pd.DataFrame) -> pd.DataFrame:
    """Chronologically ordered copy with a clean positional index.

    Cross-validation folds must never train on rows that come after the rows
    they predict, so every calibrated fit sorts by scheduled off-block first.
    """

    ordered = frame.reset_index(drop=True).assign(
        _order=pd.to_datetime(frame.reset_index(drop=True)["scheduled_off_block"], utc=True)
    )
    return (
        ordered.sort_values(["_order", "turnaround_id"], kind="mergesort")
        .drop(columns="_order")
        .reset_index(drop=True)
    )


def calibration_splits(
    n_rows: int,
    requested: int = CALIBRATION_CV_SPLITS,
) -> int:
    """Fold count that always leaves at least one row per fold."""

    return max(2, min(requested, max(2, n_rows - 1)))


def make_calibrated_pipeline(
    pipeline: Pipeline,
    method: str,
    *,
    n_splits: int,
) -> CalibratedClassifierCV:
    """Cross-fitted probability calibration over chronological folds.

    The returned ensemble keeps one fold model per chronological split, each
    with its own calibrator fitted on that fold's held-out chunk. Predictions
    average the fold models, so a served probability always comes from a
    calibrator that saw the same score distribution as its model.

    This matters: a single calibrator fitted on out-of-fold scores and then
    applied to a model refit on all data does **not** transfer (the refit model
    is sharper than the fold models), which measurably worsens Brier score and
    ECE. Keeping each calibrator next to its own fold model avoids that skew.
    """

    if method not in CALIBRATION_METHODS:
        raise ValueError(
            f"unsupported calibration method: {method}; expected one of {CALIBRATION_METHODS}"
        )
    return CalibratedClassifierCV(
        pipeline,
        method=method,
        cv=TimeSeriesSplit(n_splits=n_splits),
    )


def _safe_roc_auc(y_true: np.ndarray, scores: np.ndarray) -> float | None:
    if len(np.unique(y_true)) < 2:
        return None
    return float(roc_auc_score(y_true, scores))


def evaluate(
    y_true: pd.Series | np.ndarray,
    scores: np.ndarray,
    threshold: float,
) -> dict[str, Any]:
    y = np.asarray(y_true, dtype=int)
    scores = np.asarray(scores, dtype=float)
    predictions = (scores >= threshold).astype(int)
    precision, recall, f1, _ = precision_recall_fscore_support(
        y, predictions, average="binary", zero_division=0
    )
    matrix = confusion_matrix(y, predictions, labels=[0, 1]).tolist()
    return {
        "n": int(len(y)),
        "positive_rate": round(float(y.mean()), 4),
        "threshold": round(float(threshold), 4),
        "roc_auc": _safe_roc_auc(y, scores),
        "pr_auc": float(average_precision_score(y, scores)),
        "brier": float(brier_score_loss(y, scores)),
        "precision": float(precision),
        "recall": float(recall),
        "f1": float(f1),
        "confusion_matrix": matrix,
        "predicted_positive_rate": round(float(predictions.mean()), 4),
    }


def best_threshold(y_true: pd.Series | np.ndarray, scores: np.ndarray) -> float:
    y = np.asarray(y_true, dtype=int)
    precision, recall, thresholds = precision_recall_curve(y, scores)
    f1 = np.divide(
        2 * precision * recall,
        precision + recall,
        out=np.zeros_like(precision),
        where=(precision + recall) > 0,
    )
    if len(thresholds) == 0:
        return 0.5
    best = int(np.argmax(f1[:-1]))
    return float(np.clip(thresholds[best], 0.01, 0.99))


def _operating_points(y_true: np.ndarray, scores: np.ndarray) -> dict[str, np.ndarray]:
    """Every distinct decision point, ordered by descending threshold.

    Derived directly from the sorted scores so precision/recall/cost can be
    read without recomputing confusion matrices per candidate threshold.
    """

    order = np.argsort(-scores, kind="mergesort")
    y_sorted = y_true[order]
    scores_sorted = scores[order]
    true_positive = np.cumsum(y_sorted)
    predicted_positive = np.arange(1, len(y_sorted) + 1)
    false_positive = predicted_positive - true_positive
    total_positive = int(y_true.sum())
    false_negative = total_positive - true_positive
    recall = true_positive / max(total_positive, 1)
    precision = true_positive / predicted_positive
    f1 = np.divide(
        2 * precision * recall,
        precision + recall,
        out=np.zeros_like(precision),
        where=(precision + recall) > 0,
    )
    # Keep the last row of each tied score: it contains all rows predicted
    # positive by ``score >= threshold``.
    keep = np.r_[scores_sorted[1:] != scores_sorted[:-1], True]
    return {
        "threshold": scores_sorted[keep],
        "precision": precision[keep],
        "recall": recall[keep],
        "f1": f1[keep],
        "alert_rate": predicted_positive[keep] / max(len(y_true), 1),
        "missed_late": false_negative[keep],
        "false_alarms": false_positive[keep],
        "caught_late": true_positive[keep],
    }


def threshold_policies(
    y_true: pd.Series | np.ndarray,
    scores: np.ndarray,
    *,
    recall_floor: float = POLICY_RECALL_FLOOR,
    miss_cost: float = POLICY_MISS_COST,
    false_alarm_cost: float = POLICY_FALSE_ALARM_COST,
    max_alert_rate: float = POLICY_MAX_ALERT_RATE,
) -> dict[str, dict[str, Any]]:
    """Pick operating thresholds for explicit operational scenarios.

    - ``cost_optimal`` (default): minimize ``miss_cost * FN + false_alarm_cost
      * FP`` **subject to** an escalation capacity cap (``max_alert_rate``).
      Pure cost minimization drifts towards flagging almost every flight, which
      no shift supervisor can act on; the cap keeps the point actionable.
    - ``high_recall``: maximize precision subject to recall >= floor; use when
      the goal is to catch almost every late departure.
    - ``balanced``: maximize F1; the neutral reporting reference.

    Thresholds are selected on the validation period, in calibrated probability
    space, so the held-out test period never influences the choice.
    """

    y = np.asarray(y_true, dtype=int)
    scores = np.asarray(scores, dtype=float)
    points = _operating_points(y, scores)
    cost = miss_cost * points["missed_late"] + false_alarm_cost * points["false_alarms"]

    balanced_index = int(np.argmax(points["f1"]))
    eligible = np.flatnonzero(points["recall"] >= recall_floor)
    if len(eligible):
        recall_index = int(eligible[np.argmax(points["precision"][eligible])])
    else:
        recall_index = int(np.argmax(points["recall"]))
    within_capacity = np.flatnonzero(points["alert_rate"] <= max_alert_rate)
    if len(within_capacity):
        cost_index = int(within_capacity[np.argmin(cost[within_capacity])])
    else:
        cost_index = int(np.argmin(cost))

    chosen = {
        "cost_optimal": cost_index,
        "high_recall": recall_index,
        "balanced": balanced_index,
    }
    params = {
        "miss_cost": miss_cost,
        "false_alarm_cost": false_alarm_cost,
        "recall_floor": recall_floor,
        "max_alert_rate": max_alert_rate,
    }
    return {
        name: _policy_summary(y, scores, float(points["threshold"][chosen[name]]), params)
        for name in RISK_POLICIES
    }


def _policy_summary(
    y_true: np.ndarray,
    scores: np.ndarray,
    threshold: float,
    params: dict[str, float],
) -> dict[str, Any]:
    metrics = evaluate(y_true, scores, threshold)
    matrix = metrics["confusion_matrix"]
    false_positive = int(matrix[0][1])
    false_negative = int(matrix[1][0])
    cost = params["miss_cost"] * false_negative + params["false_alarm_cost"] * false_positive
    return {
        "threshold": float(threshold),
        "params": dict(params),
        "metrics": metrics,
        "caught_late": int(matrix[1][1]),
        "missed_late": false_negative,
        "false_alarms": false_positive,
        "alert_rate": round(float(metrics["predicted_positive_rate"]), 4),
        "expected_cost_per_1000": round(1000.0 * cost / max(len(y_true), 1), 2),
    }


def policies_at(
    y_true: pd.Series | np.ndarray,
    scores: np.ndarray,
    policies: dict[str, dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Re-evaluate an existing policy set on new scores (the held-out test)."""

    y = np.asarray(y_true, dtype=int)
    scores = np.asarray(scores, dtype=float)
    return {
        name: _policy_summary(y, scores, float(entry["threshold"]), entry["params"])
        for name, entry in policies.items()
    }


def rule_score(frame: pd.DataFrame) -> np.ndarray:
    """A transparent operational baseline, not a fitted model.

    The raw heuristic is squashed into [0, 1] so it can be compared on Brier
    score as well as ranking metrics. This is a pseudo-probability, not a
    calibrated operational probability.
    """

    raw = (
        frame["max_delay_so_far"].fillna(0).to_numpy()
        + 0.50 * frame["overdue_planned_min"].fillna(0).to_numpy()
        + 0.20 * frame["on_block_delay_min"].fillna(0).to_numpy()
        - 0.30 * frame["slack_min"].fillna(0).to_numpy()
        + 10.0 * frame["deicing"].fillna(0).to_numpy()
        + 0.50
        * np.maximum(0, frame["active_turnarounds_at_cutoff"].fillna(0).to_numpy() - 10)
    )
    return 1.0 / (1.0 + np.exp(-np.clip((raw - 12.0) / 8.0, -20, 20)))


def split_summary(
    train: pd.DataFrame, validation: pd.DataFrame, test: pd.DataFrame
) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for name, frame in (("train", train), ("validation", validation), ("test", test)):
        dates = pd.to_datetime(frame["flight_date"])
        result[name] = {
            "rows": int(len(frame)),
            "late_rate": round(float(frame["late"].mean()), 4),
            "start_date": str(dates.min().date()),
            "end_date": str(dates.max().date()),
        }
    return result


def _importance_frame(
    pipeline: Pipeline,
    frame: pd.DataFrame,
    y_true: np.ndarray,
    seed: int,
) -> pd.DataFrame:
    """Permutation importance on the validation period.

    Built-in tree importances on a one-hot matrix are hard to read and can be
    all zero for histogram boosting; permuting the raw columns gives an
    interpretable AP drop for the actual operational inputs.
    """

    result = permutation_importance(
        pipeline,
        frame.loc[:, list(FEATURE_COLUMNS)],
        y_true,
        scoring="average_precision",
        n_repeats=5,
        random_state=seed,
        n_jobs=1,
    )
    return (
        pd.DataFrame(
            {
                "feature": list(FEATURE_COLUMNS),
                "importance": result.importances_mean,
                "importance_std": result.importances_std,
            }
        )
        .sort_values("importance", ascending=False)
        .reset_index(drop=True)
    )


def describe_policies(
    policies: dict[str, dict[str, Any]],
    *,
    evaluated_on: str,
) -> dict[str, Any]:
    """Compact, report-ready summary of every threshold policy."""

    return {
        "evaluated_on": evaluated_on,
        "default": DEFAULT_RISK_POLICY,
        "policies": {
            name: {
                "threshold": round(float(entry["threshold"]), 4),
                "precision": round(float(entry["metrics"]["precision"]), 4),
                "recall": round(float(entry["metrics"]["recall"]), 4),
                "f1": round(float(entry["metrics"]["f1"]), 4),
                "alert_rate": round(float(entry["metrics"]["predicted_positive_rate"]), 4),
                "caught_late": entry["caught_late"],
                "missed_late": entry["missed_late"],
                "false_alarms": entry["false_alarms"],
                "expected_cost_per_1000": entry["expected_cost_per_1000"],
                "params": entry["params"],
            }
            for name, entry in policies.items()
        },
    }


def _reference_row(frame: pd.DataFrame) -> dict[str, Any]:
    reference: dict[str, Any] = {}
    for column in FEATURE_COLUMNS:
        series = frame[column]
        if column in CATEGORICAL_FEATURES:
            mode = series.mode(dropna=True)
            reference[column] = str(mode.iloc[0]) if not mode.empty else "UNKNOWN"
        else:
            median = series.median()
            reference[column] = 0.0 if pd.isna(median) else float(median)
    return reference


def _model_card(
    bundle: ModelBundle,
    split: dict[str, Any],
    metrics: dict[str, Any],
    importance: pd.DataFrame,
    dataset: TurnaroundDataset,
) -> str:
    selected = metrics["selected"]
    calibration = metrics["calibration"]
    policy_test = metrics["policies"]["test"]["policies"]
    cost_params = policy_test["cost_optimal"]["params"]
    recall_floor = policy_test["high_recall"]["params"]["recall_floor"]
    calibration_label = (
        f"{calibration['method']}, cross-fitted over "
        f"{calibration['n_splits_final']} chronological folds"
    )
    validation_late = f"{metrics['split']['validation']['late_rate']:.1%}"
    test_late = f"{metrics['split']['test']['late_rate']:.1%}"
    monitoring = metrics.get("monitoring") or {}
    brier_raw = f"{calibration['brier_raw_test']:.4f}"
    brier_calibrated = f"{calibration['brier_calibrated_test']:.4f}"
    ece_raw = f"{calibration['ece_raw_test']:.4f}"
    ece_calibrated = f"{calibration['ece_calibrated_test']:.4f}"
    top_features = "\n".join(
        f"| `{row.feature}` | {row.importance:.4f} |"
        for row in importance.head(12).itertuples()
    )
    dataset_summary = dataset.summary()

    def split_row(label: str, key: str) -> str:
        item = split[key]
        return (
            f"| {label} | {item['rows']:,} | {item['late_rate']:.1%} | "
            f"{item['start_date']} → {item['end_date']} |"
        )

    def result_row(label: str, validation: dict[str, Any], test: dict[str, Any]) -> str:
        return (
            f"| {label} | {validation['pr_auc']:.3f} | {test['pr_auc']:.3f} | "
            f"{test['roc_auc'] or 0:.3f} | {test['brier']:.3f} |"
        )

    def policy_row(name: str, source: dict[str, Any]) -> str:
        item = source[name]
        return (
            f"| `{name}` | {item['threshold']:.3f} | {item['precision']:.3f} | "
            f"{item['recall']:.3f} | {item['f1']:.3f} | {item['alert_rate']:.1%} | "
            f"{item['missed_late']} | {item['false_alarms']} | "
            f"{item['expected_cost_per_1000']:.1f} |"
        )

    split_rows = "\n".join(
        split_row(label, key)
        for label, key in (("Train", "train"), ("Validation", "validation"), ("Test", "test"))
    )
    result_rows = "\n".join(
        (
            result_row(
                "Prior baseline",
                metrics["baselines"]["prior"]["validation"],
                metrics["baselines"]["prior"]["test"],
            ),
            result_row(
                "Rule baseline",
                metrics["baselines"]["rule"]["validation"],
                metrics["baselines"]["rule"]["test"],
            ),
            result_row(
                "Selected model (raw scores)",
                selected["validation"],
                selected["raw_test"],
            ),
        )
    )
    policy_rows = "\n".join(policy_row(name, policy_test) for name in policy_test)
    reliability_rows = "\n".join(
        f"| {row['bin_low']:.1f}–{row['bin_high']:.1f} | {row['count']} | "
        f"{row['mean_score']:.3f} | {row['observed_rate']:.3f} | {row['gap']:.3f} |"
        for row in calibration["reliability_test"]
    )

    return f"""# AeroOps Turnaround Delay Risk — Model Card

Version: `{bundle.metadata["model_version"]}`  
Trained at: `{bundle.metadata["trained_at"]}`  
Model: `{bundle.metadata["model_name"]}`  
Calibration: `{calibration_label}`  
Default policy: `{bundle.default_policy}` at threshold `{bundle.threshold:.3f}`

## Intended use

Decision support for ground-handling shift supervisors: identify turnarounds
that are at risk of leaving the stand 15+ minutes late, so the team can
escalate before the delay is locked in.

**Not intended for:** automated dispatch, safety-critical decisions, aircraft
separation, or any real operational deployment without airport-specific
validation, governance, and monitoring.

## Data

- Source: **synthetic**, generated from domain rules. It is not real airline or
  airport performance data.
- Turnarounds: {dataset_summary["turnarounds"]:,}
- Milestone rows: {dataset_summary["milestones"]:,}
- Date range: {dataset_summary["start_date"]} → {dataset_summary["end_date"]}
- Label: `actual_off_block - scheduled_off_block >= {LABEL_THRESHOLD_MIN} min`
- Positive rate: {dataset_summary["late_rate"]:.1%}
- Prediction cutoff: scheduled off-block − {PREDICTION_HORIZON_MIN} minutes
- Leakage control: only actual milestone events at or before the cutoff are
  used; future actuals are ignored by construction.

## Split

| Split | Rows | Late rate | Dates |
|---|---:|---:|---|
{split_rows}

The split is chronological: later dates are never used to train earlier dates.

## Results (ranking, raw model scores)

| Model | Val PR-AUC | Test PR-AUC | Test ROC-AUC | Brier |
|---|---:|---:|---:|---:|
{result_rows}

PR-AUC is the primary metric because the positive class is the operationally
costly minority. Ranking metrics are computed on raw scores; operating points
(precision/recall) are in the threshold policy section below.

## Calibration

Served probabilities come from a **cross-fitted** ensemble: one model per
chronological fold, each with its own calibrator fitted on that fold's held-out
chunk. Predictions average the fold models, so a served probability always
comes from a calibrator that saw the same score distribution as its model.

A single calibrator fitted on out-of-fold scores and then applied to a model
refit on all data does not transfer (the refit model is sharper), and measurably
worsens Brier score and ECE; that is why each calibrator stays with its fold.
The calibration **method** is chosen on the untouched validation period, then
the ensemble is refit on train + validation. Raw scores below come from an
uncalibrated refit of the same architecture.

| Scores | Test Brier | Test ECE |
|---|---:|---:|
| Raw model output | {brier_raw} | {ece_raw} |
| Calibrated | {brier_calibrated} | {ece_calibrated} |

Brier mixes calibration and sharpness; ECE isolates calibration. A calibrated
score of 0.30 means roughly 30% of comparable turnarounds actually left late.

### Reliability on the test period

| Bin | Rows | Mean predicted | Observed late | Gap |
|---|---:|---:|---:|---:|
{reliability_rows}

## Threshold policy

A threshold is a business decision, not a default. Policies are selected on the
validation period in calibrated probability space, then evaluated on the
held-out test period:

| Policy | Thr. | Precision | Recall | F1 | Alert rate | Missed | False alarms | Cost / 1000 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
{policy_rows}

- `cost_optimal` (default) minimizes miss cost × false negatives plus
  false-alarm cost × false positives, inside an escalation capacity cap of
  {cost_params["max_alert_rate"]:.0%} of turnarounds. The default
  {cost_params["miss_cost"]:.0f}:{cost_params["false_alarm_cost"]:.0f} ratio treats a missed
  late departure as more expensive than an unnecessary escalation, but keeps
  the alert list workable for one shift.
- `high_recall` maximizes precision subject to recall ≥ {recall_floor:.2f} on
  the selection data.
- `balanced` maximizes F1 and is the neutral reference.

The default policy is the one the API and dashboard use unless a request asks
for another policy explicitly. Thresholds are chosen on the validation period
only; the two columns differ because the periods differ (late rate
{validation_late} vs {test_late}), and a shift in the base rate moves both
precision and recall. The test column is an honest out-of-period check.

## Monitoring

Training writes `reports/reference_profile.json`: per-feature quantile bins and
category shares from the training period, the served model's validation
probability histogram, and the validation Brier/ECE baseline. The API compares
the live prediction window against this reference:

- **Input drift:** population stability index (PSI) per feature; watch at
  {monitoring["psi_watch"]} and alert at {monitoring["psi_alert"]}. A standardized
  mean shift flags quiet mean moves. Until {monitoring["min_observations"]}
  observations (and {monitoring["min_feature_samples"]} samples per feature)
  accumulate, statuses stay `insufficient`: PSI on a handful of samples is
  noise, and the monitor must not raise false alarms on it.
- **Prediction drift:** PSI of the served probability distribution against the
  validation histogram.
- **Calibration drift:** once at least {monitoring["min_labels"]} off-block
  outcomes have matured, live Brier and ECE are compared with the reference
  ({monitoring["reference_brier"]:.4f} Brier, {monitoring["reference_ece"]:.4f} ECE).

The monitor is in-memory and bounded; it observes the flights that are actually
scored (a sample, not every turnaround), and it sees labels only after off-block
is reported. `GET /drift` exposes the current snapshot and status.

## Top global features

| Feature | Importance |
|---|---:|
{top_features}

## Limitations

- Synthetic data cannot establish real-world causal effects or expected ROI.
- The simulation may encode relationships that are stronger or simpler than a
  real airport's operations.
- The 10:1 miss-to-false-alarm cost ratio is an assumption for the demo. Real
  thresholds must be re-derived from the airline's/airport's delay cost model.
- Calibration is fitted on synthetic out-of-fold scores; a real feed needs drift
  monitoring, periodic re-calibration, and a held-out calibration window.
- A real deployment needs AODB/AIDX validation, retraining, access control, and
  human-in-the-loop review.
- Per-request reason codes use ablation against a training reference row; they
  are approximate and not causal.
"""


def candidate_factories(seed: int) -> dict[str, Any]:
    """Fresh, unfitted pipeline factories.

    Fold training and the final refit must never reuse a fitted estimator, so
    candidates are built as factories rather than shared instances.
    """

    return {
        "logistic_regression": lambda: build_pipeline(
            LogisticRegression(
                max_iter=3000,
                C=1.0,
                solver="lbfgs",
                random_state=seed,
            )
        ),
        "hist_gradient_boosting": lambda: build_pipeline(
            HistGradientBoostingClassifier(
                max_iter=300,
                learning_rate=0.05,
                max_leaf_nodes=31,
                min_samples_leaf=20,
                l2_regularization=1.0,
                early_stopping=False,
                random_state=seed,
            )
        ),
    }


def train_and_save(
    dataset: TurnaroundDataset,
    artifact_dir: Path = DEFAULT_ARTIFACT_DIR,
    report_dir: Path = DEFAULT_REPORT_DIR,
    test_fraction: float = 0.20,
    validation_fraction: float = 0.15,
    seed: int = RANDOM_SEED,
    miss_cost: float = POLICY_MISS_COST,
    false_alarm_cost: float = POLICY_FALSE_ALARM_COST,
    recall_floor: float = POLICY_RECALL_FLOOR,
    max_alert_rate: float = POLICY_MAX_ALERT_RATE,
) -> ModelBundle:
    frame = build_training_frame(dataset)
    train, validation, test = split_by_time(
        frame,
        test_fraction=test_fraction,
        validation_fraction=validation_fraction,
    )
    split = split_summary(train, validation, test)
    x_train = feature_frame(train)
    y_train = train["late"].to_numpy()
    x_validation = feature_frame(validation)
    y_validation = validation["late"].to_numpy()
    x_test = feature_frame(test)
    y_test = test["late"].to_numpy()

    prior_score = np.full(len(validation), float(y_train.mean()))
    prior_threshold = 0.5
    prior_validation = evaluate(y_validation, prior_score, prior_threshold)
    prior_test = evaluate(y_test, np.full(len(test), float(y_train.mean())), prior_threshold)

    rule_validation_score = rule_score(validation)
    rule_threshold = best_threshold(y_validation, rule_validation_score)
    rule_validation = evaluate(y_validation, rule_validation_score, rule_threshold)
    rule_test = evaluate(y_test, rule_score(test), rule_threshold)

    factories = candidate_factories(seed)
    results: dict[str, Any] = {}
    fitted: dict[str, Pipeline] = {}
    for name, factory in factories.items():
        pipeline = factory()
        pipeline.fit(x_train, y_train)
        scores = _scores(pipeline, x_validation)
        threshold = best_threshold(y_validation, scores)
        results[name] = {
            "validation": evaluate(y_validation, scores, threshold),
            "threshold": threshold,
        }
        fitted[name] = pipeline

    selected_name = max(
        results,
        key=lambda name: (
            results[name]["validation"]["pr_auc"],
            -results[name]["validation"]["brier"],
        ),
    )
    make_selected = factories[selected_name]

    # Calibration method is chosen on the untouched validation period: each
    # candidate ensemble is trained on train only, so validation rows are out of
    # sample for both the fold models and their calibrators.
    calibration_candidates: dict[str, Any] = {}
    calibration_probabilities: dict[str, np.ndarray] = {}
    x_train_sorted = sorted_by_time(train)
    x_train_sorted_features = feature_frame(x_train_sorted)
    y_train_sorted = x_train_sorted["late"].to_numpy()
    n_splits_train = calibration_splits(len(x_train_sorted))
    for method in CALIBRATION_METHODS:
        candidate = make_calibrated_pipeline(
            make_selected(), method, n_splits=n_splits_train
        )
        candidate.fit(x_train_sorted_features, y_train_sorted)
        probabilities = candidate.predict_proba(x_validation)[:, 1]
        calibration_probabilities[method] = probabilities
        rows, ece = reliability_table(y_validation, probabilities)
        calibration_candidates[method] = {
            "brier": float(brier_score_loss(y_validation, probabilities)),
            "ece": float(ece),
            "pr_auc": float(average_precision_score(y_validation, probabilities)),
            "reliability": rows,
        }
    calibration_method = min(
        CALIBRATION_METHODS,
        key=lambda method: (
            calibration_candidates[method]["brier"],
            calibration_candidates[method]["ece"],
        ),
    )
    validation_probabilities = calibration_probabilities[calibration_method]

    # Drift izleme referansı: eğitim özellik dağılımları + servis edilen
    # modelin validation dönemindeki (out-of-sample) olasılıkları.
    reference_profile = build_reference_profile(
        train, validation_probabilities, y_validation
    )

    # Threshold policies are selected on the validation period, in calibrated
    # probability space, so the cost/recall trade-off is decided on data the
    # test period never touches.
    validation_policies = threshold_policies(
        y_validation,
        validation_probabilities,
        recall_floor=recall_floor,
        miss_cost=miss_cost,
        false_alarm_cost=false_alarm_cost,
        max_alert_rate=max_alert_rate,
    )
    default_policy = DEFAULT_RISK_POLICY
    selected_threshold = float(validation_policies[default_policy]["threshold"])

    # Final artifacts: serving model is the cross-fitted calibrated ensemble
    # refit on train + validation; the raw refit of the same architecture is
    # kept for raw-score comparison and ablation reason codes.
    train_val = sorted_by_time(pd.concat([train, validation], ignore_index=True))
    x_train_val = feature_frame(train_val)
    y_train_val = train_val["late"].to_numpy()
    n_splits_final = calibration_splits(len(train_val))
    serving_model = make_calibrated_pipeline(
        make_selected(), calibration_method, n_splits=n_splits_final
    )
    serving_model.fit(x_train_val, y_train_val)

    raw_model = make_selected()
    raw_model.fit(x_train_val, y_train_val)

    test_raw = _scores(raw_model, x_test)
    test_calibrated = serving_model.predict_proba(x_test)[:, 1]
    raw_test = evaluate(y_test, test_raw, selected_threshold)
    selected_test = evaluate(y_test, test_calibrated, selected_threshold)
    test_policies = policies_at(y_test, test_calibrated, validation_policies)
    selected_validation = validation_policies[default_policy]["metrics"]

    # Also report each candidate on test for transparency. These are not used
    # for selection, but they make the comparison auditable.
    for name, pipeline in fitted.items():
        threshold = float(results[name]["threshold"])
        results[name]["test"] = evaluate(y_test, _scores(pipeline, x_test), threshold)

    importance = _importance_frame(
        fitted[selected_name], x_validation, y_validation, seed
    )
    reliability, ece_calibrated = reliability_table(y_test, test_calibrated)
    ece_raw = expected_calibration_error(y_test, test_raw)

    calibration_summary = {
        "method": calibration_method,
        "fit": (
            "cross-fitted chronological folds; each fold model calibrated on its "
            "own held-out chunk"
        ),
        "n_splits_train": int(n_splits_train),
        "n_splits_final": int(n_splits_final),
        "validation_candidates": {
            method: {key: value for key, value in entry.items() if key != "reliability"}
            for method, entry in calibration_candidates.items()
        },
        "brier_raw_test": round(float(raw_test["brier"]), 4),
        "brier_calibrated_test": round(float(selected_test["brier"]), 4),
        "ece_raw_test": round(float(ece_raw), 4),
        "ece_calibrated_test": round(float(ece_calibrated), 4),
    }
    metadata = {
        "model_version": f"0.2.0-{datetime.now(UTC):%Y%m%dT%H%M%SZ}",
        "trained_at": datetime.now(UTC).isoformat(),
        "model_name": selected_name,
        "label_threshold_min": LABEL_THRESHOLD_MIN,
        "prediction_horizon_min": PREDICTION_HORIZON_MIN,
        "random_seed": seed,
        "feature_count": len(FEATURE_COLUMNS),
        "train_rows": int(len(train)),
        "validation_rows": int(len(validation)),
        "test_rows": int(len(test)),
        "selected_threshold": selected_threshold,
        "default_policy": default_policy,
        "thresholds": {
            name: float(entry["threshold"])
            for name, entry in validation_policies.items()
        },
        "calibration": calibration_summary,
        "monitoring": summarize_reference_policy(reference_profile),
        "cost_policy": {
            "miss_cost": miss_cost,
            "false_alarm_cost": false_alarm_cost,
            "recall_floor": recall_floor,
            "max_alert_rate": max_alert_rate,
        },
        "split": split,
    }
    metrics = {
        "dataset": dataset.summary(),
        "split": split,
        "baselines": {
            "prior": {
                "threshold": prior_threshold,
                "validation": prior_validation,
                "test": prior_test,
            },
            "rule": {
                "threshold": rule_threshold,
                "validation": rule_validation,
                "test": rule_test,
            },
        },
        "candidates": results,
        "calibration": {**calibration_summary, "reliability_test": reliability},
        "monitoring": summarize_reference_policy(reference_profile),
        "policies": {
            "validation": describe_policies(
                validation_policies,
                evaluated_on="validation period, calibrated probabilities",
            ),
            "test": describe_policies(
                test_policies, evaluated_on="held-out test period"
            ),
        },
        "selected": {
            "name": selected_name,
            "default_policy": default_policy,
            "threshold": selected_threshold,
            "validation": selected_validation,
            "test": selected_test,
            "raw_test": raw_test,
        },
        "limitations": [
            "Synthetic data; not real airport or airline performance.",
            "Cost ratio and recall floor are demo assumptions, not measured costs.",
            "Reason codes are ablation-based, not causal.",
            "No production monitoring or drift detection yet.",
        ],
    }
    bundle = ModelBundle(
        pipeline=serving_model,
        threshold=selected_threshold,
        reference_row=_reference_row(train),
        metadata=metadata,
        metrics=metrics,
        feature_importance=importance.head(30).to_dict("records"),
        calibration_method=calibration_method,
        thresholds={
            name: float(entry["threshold"])
            for name, entry in validation_policies.items()
        },
        default_policy=default_policy,
        raw_pipeline=raw_model,
        reference_profile=reference_profile,
    )

    artifact_dir.mkdir(parents=True, exist_ok=True)
    report_dir.mkdir(parents=True, exist_ok=True)
    joblib.dump(bundle, artifact_dir / "model.joblib")
    frame.to_csv(artifact_dir / "training_frame.csv", index=False)
    importance.to_csv(report_dir / "feature_importance.csv", index=False)
    pd.DataFrame(reliability).to_csv(report_dir / "reliability.csv", index=False)
    (report_dir / "reference_profile.json").write_text(
        json.dumps(reference_profile, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (report_dir / "metrics.json").write_text(
        json.dumps(metrics, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    (report_dir / "model_card.md").write_text(
        _model_card(bundle, split, metrics, importance, dataset), encoding="utf-8"
    )
    return bundle


def load_bundle(path: Path = DEFAULT_ARTIFACT_DIR / "model.joblib") -> ModelBundle:
    bundle = joblib.load(path)
    # Artifacts trained before calibration and threshold policies existed can
    # still be loaded; they behave like an uncalibrated single-threshold model.
    if not getattr(bundle, "calibration_method", None):
        bundle.calibration_method = "none"
    if not getattr(bundle, "thresholds", None):
        bundle.thresholds = {}
    if not getattr(bundle, "default_policy", None):
        bundle.default_policy = DEFAULT_RISK_POLICY
    if not hasattr(bundle, "raw_pipeline"):
        bundle.raw_pipeline = None
    if not getattr(bundle, "reference_profile", None):
        bundle.reference_profile = None
    return bundle
