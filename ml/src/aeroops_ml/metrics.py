"""Calibration metrics shared by training, reporting and drift monitoring."""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from .config import CALIBRATION_ECE_BINS


def reliability_table(
    y_true: pd.Series | np.ndarray,
    scores: np.ndarray,
    *,
    bins: int = CALIBRATION_ECE_BINS,
) -> tuple[list[dict[str, Any]], float]:
    """Reliability bins and expected calibration error (ECE).

    ECE is the count-weighted mean gap between the predicted probability and
    the observed late rate per bin; lower is better. It is reported alongside
    Brier score because Brier mixes calibration and sharpness.
    """

    y = np.asarray(y_true, dtype=int)
    scores = np.asarray(scores, dtype=float)
    edges = np.linspace(0.0, 1.0, bins + 1)
    index = np.clip(np.digitize(scores, edges[1:-1], right=False), 0, bins - 1)
    rows: list[dict[str, Any]] = []
    ece = 0.0
    total = max(len(y), 1)
    for bin_index in range(bins):
        mask = index == bin_index
        count = int(mask.sum())
        if count == 0:
            continue
        mean_score = float(scores[mask].mean())
        observed = float(y[mask].mean())
        gap = abs(mean_score - observed)
        ece += (count / total) * gap
        rows.append(
            {
                "bin_low": round(float(edges[bin_index]), 4),
                "bin_high": round(float(edges[bin_index + 1]), 4),
                "count": count,
                "mean_score": round(mean_score, 4),
                "observed_rate": round(observed, 4),
                "gap": round(gap, 4),
            }
        )
    return rows, float(ece)


def expected_calibration_error(
    y_true: pd.Series | np.ndarray,
    scores: np.ndarray,
    *,
    bins: int = CALIBRATION_ECE_BINS,
) -> float:
    return reliability_table(y_true, scores, bins=bins)[1]


def brier_score(
    y_true: pd.Series | np.ndarray,
    scores: np.ndarray,
) -> float:
    y = np.asarray(y_true, dtype=float)
    scores = np.asarray(scores, dtype=float)
    return float(np.mean((scores - y) ** 2))
