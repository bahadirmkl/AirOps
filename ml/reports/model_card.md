# AeroOps Turnaround Delay Risk — Model Card

Version: `0.2.0-20261027T132806Z`  
Trained at: `2026-10-27T13:28:06.985428+00:00`  
Model: `hist_gradient_boosting`  
Calibration: `isotonic, cross-fitted over 5 chronological folds`  
Default policy: `cost_optimal` at threshold `0.208`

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
- Turnarounds: 6,954
- Milestone rows: 55,632
- Date range: 2026-07-28 → 2026-10-25
- Label: `actual_off_block - scheduled_off_block >= 15 min`
- Positive rate: 9.1%
- Prediction cutoff: scheduled off-block − 30 minutes
- Leakage control: only actual milestone events at or before the cutoff are
  used; future actuals are ignored by construction.

## Split

| Split | Rows | Late rate | Dates |
|---|---:|---:|---|
| Train | 4,505 | 7.1% | 2026-07-28 → 2026-09-23 |
| Validation | 1,070 | 17.5% | 2026-09-24 → 2026-10-07 |
| Test | 1,379 | 9.2% | 2026-10-08 → 2026-10-25 |

The split is chronological: later dates are never used to train earlier dates.

## Results (ranking, raw model scores)

| Model | Val PR-AUC | Test PR-AUC | Test ROC-AUC | Brier |
|---|---:|---:|---:|---:|
| Prior baseline | 0.175 | 0.092 | 0.500 | 0.084 |
| Rule baseline | 0.745 | 0.610 | 0.874 | 0.224 |
| Selected model (raw scores) | 0.795 | 0.710 | 0.902 | 0.048 |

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
| Raw model output | 0.0476 | 0.0334 |
| Calibrated | 0.0455 | 0.0129 |

Brier mixes calibration and sharpness; ECE isolates calibration. A calibrated
score of 0.30 means roughly 30% of comparable turnarounds actually left late.

### Reliability on the test period

| Bin | Rows | Mean predicted | Observed late | Gap |
|---|---:|---:|---:|---:|
| 0.0–0.1 | 1190 | 0.024 | 0.027 | 0.003 |
| 0.1–0.2 | 62 | 0.136 | 0.226 | 0.090 |
| 0.2–0.3 | 28 | 0.245 | 0.250 | 0.005 |
| 0.3–0.4 | 16 | 0.335 | 0.438 | 0.103 |
| 0.4–0.5 | 20 | 0.457 | 0.600 | 0.143 |
| 0.5–0.6 | 12 | 0.547 | 0.583 | 0.036 |
| 0.6–0.7 | 10 | 0.662 | 0.900 | 0.238 |
| 0.7–0.8 | 9 | 0.759 | 0.778 | 0.019 |
| 0.8–0.9 | 5 | 0.872 | 1.000 | 0.128 |
| 0.9–1.0 | 27 | 0.977 | 1.000 | 0.023 |

## Threshold policy

A threshold is a business decision, not a default. Policies are selected on the
validation period in calibrated probability space, then evaluated on the
held-out test period:

| Policy | Thr. | Precision | Recall | F1 | Alert rate | Missed | False alarms | Cost / 1000 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `cost_optimal` | 0.208 | 0.635 | 0.630 | 0.632 | 9.1% | 47 | 46 | 306.0 |
| `high_recall` | 0.097 | 0.497 | 0.748 | 0.598 | 13.9% | 32 | 96 | 255.3 |
| `balanced` | 0.313 | 0.766 | 0.567 | 0.652 | 6.8% | 55 | 22 | 335.0 |

- `cost_optimal` (default) minimizes miss cost × false negatives plus
  false-alarm cost × false positives, inside an escalation capacity cap of
  20% of turnarounds. The default
  8:1 ratio treats a missed
  late departure as more expensive than an unnecessary escalation, but keeps
  the alert list workable for one shift.
- `high_recall` maximizes precision subject to recall ≥ 0.85 on
  the selection data.
- `balanced` maximizes F1 and is the neutral reference.

The default policy is the one the API and dashboard use unless a request asks
for another policy explicitly. Thresholds are chosen on the validation period
only; the two columns differ because the periods differ (late rate
17.5% vs 9.2%), and a shift in the base rate moves both
precision and recall. The test column is an honest out-of-period check.

## Monitoring

Training writes `reports/reference_profile.json`: per-feature quantile bins and
category shares from the training period, the served model's validation
probability histogram, and the validation Brier/ECE baseline. The API compares
the live prediction window against this reference:

- **Input drift:** population stability index (PSI) per feature; watch at
  0.1 and alert at 0.25. A standardized
  mean shift flags quiet mean moves. Until 30
  observations (and 20 samples per feature)
  accumulate, statuses stay `insufficient`: PSI on a handful of samples is
  noise, and the monitor must not raise false alarms on it.
- **Prediction drift:** PSI of the served probability distribution against the
  validation histogram.
- **Calibration drift:** once at least 40 off-block
  outcomes have matured, live Brier and ECE are compared with the reference
  (0.0714 Brier, 0.0318 ECE).

The monitor is in-memory and bounded; it observes the flights that are actually
scored (a sample, not every turnaround), and it sees labels only after off-block
is reported. `GET /drift` exposes the current snapshot and status.

## Top global features

| Feature | Importance |
|---|---:|
| `overdue_planned_min` | 0.2377 |
| `last_completed_delay` | 0.2069 |
| `weather_score` | 0.0843 |
| `active_turnarounds_at_cutoff` | 0.0082 |
| `sum_delay_so_far` | 0.0070 |
| `remaining_planned_min` | 0.0058 |
| `max_delay_so_far` | 0.0041 |
| `mean_delay_so_far` | 0.0028 |
| `current_milestone` | 0.0019 |
| `aircraft_type` | 0.0018 |
| `on_block_delay_min` | 0.0017 |
| `taxi_out_min` | 0.0013 |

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
