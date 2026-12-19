"""CLI: generate synthetic data, train the model, and write evidence reports."""

from __future__ import annotations

import argparse
from pathlib import Path

from .config import (
    DEFAULT_ARTIFACT_DIR,
    DEFAULT_DATA_DIR,
    DEFAULT_DAYS,
    DEFAULT_FLIGHTS_PER_DAY,
    DEFAULT_REPORT_DIR,
    POLICY_FALSE_ALARM_COST,
    POLICY_MAX_ALERT_RATE,
    POLICY_MISS_COST,
    POLICY_RECALL_FLOOR,
    RANDOM_SEED,
)
from .data import generate_dataset
from .modeling import train_and_save


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--days", type=int, default=DEFAULT_DAYS)
    parser.add_argument("--flights-per-day", type=int, default=DEFAULT_FLIGHTS_PER_DAY)
    parser.add_argument("--seed", type=int, default=RANDOM_SEED)
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    parser.add_argument("--artifact-dir", type=Path, default=DEFAULT_ARTIFACT_DIR)
    parser.add_argument("--report-dir", type=Path, default=DEFAULT_REPORT_DIR)
    parser.add_argument(
        "--miss-cost",
        type=float,
        default=POLICY_MISS_COST,
        help="relative cost of missing a late departure (false negative)",
    )
    parser.add_argument(
        "--false-alarm-cost",
        type=float,
        default=POLICY_FALSE_ALARM_COST,
        help="relative cost of an unnecessary escalation (false positive)",
    )
    parser.add_argument(
        "--recall-floor",
        type=float,
        default=POLICY_RECALL_FLOOR,
        help="minimum recall for the high_recall policy",
    )
    parser.add_argument(
        "--max-alert-rate",
        type=float,
        default=POLICY_MAX_ALERT_RATE,
        help="escalation capacity cap for the cost_optimal policy (share of turnarounds)",
    )
    return parser


def main() -> None:
    args = build_parser().parse_args()
    dataset = generate_dataset(
        days=args.days,
        flights_per_day=args.flights_per_day,
        seed=args.seed,
    )
    dataset.save(args.data_dir)
    print("dataset:", dataset.summary())
    bundle = train_and_save(
        dataset,
        artifact_dir=args.artifact_dir,
        report_dir=args.report_dir,
        seed=args.seed,
        miss_cost=args.miss_cost,
        false_alarm_cost=args.false_alarm_cost,
        recall_floor=args.recall_floor,
        max_alert_rate=args.max_alert_rate,
    )
    print("model:", bundle.metadata["model_name"])
    print("calibration:", bundle.calibration_method)
    print("default policy:", bundle.default_policy, "threshold:", round(bundle.threshold, 4))
    print("policy thresholds:", {k: round(v, 4) for k, v in bundle.thresholds.items()})
    print(
        "calibration summary:",
        {k: v for k, v in bundle.metrics["calibration"].items() if k != "reliability_test"},
    )
    print("test (default policy):", bundle.metrics["selected"]["test"])
    print("model card:", args.report_dir / "model_card.md")


if __name__ == "__main__":
    main()
