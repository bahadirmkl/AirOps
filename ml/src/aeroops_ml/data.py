"""Deterministic synthetic AODB / turnaround data.

The data is intentionally simulated. It encodes domain relationships (late
on-block, weather, ground-load, aircraft size, deicing) so that a model has a
real signal to learn, while avoiding any claim about a real airport's
performance. The simulation writes both a flight-level table and a long
milestone/event table, mirroring the shape of an AODB + A-CDM feed.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from .config import (
    AIRCRAFT,
    AIRLINE_WEIGHTS,
    AIRLINES,
    DEFAULT_DAYS,
    DEFAULT_FLIGHTS_PER_DAY,
    END_DATE,
    LABEL_THRESHOLD_MIN,
    MILESTONE_SEQUENCE,
    MILESTONE_SHARES,
    PREDICTION_HORIZON_MIN,
    STANDS,
    StandSpec,
)


@dataclass(frozen=True)
class TurnaroundDataset:
    """Flight-level turnarounds and their long-form milestones."""

    turnarounds: pd.DataFrame
    milestones: pd.DataFrame

    def summary(self) -> dict[str, object]:
        late_rate = float(self.turnarounds["late"].mean())
        return {
            "turnarounds": int(len(self.turnarounds)),
            "milestones": int(len(self.milestones)),
            "start_date": str(self.turnarounds["flight_date"].min()),
            "end_date": str(self.turnarounds["flight_date"].max()),
            "late_rows": int(self.turnarounds["late"].sum()),
            "late_rate": round(late_rate, 4),
            "mean_delay_min": round(float(self.turnarounds["off_block_delay_min"].mean()), 2),
            "median_delay_min": round(
                float(self.turnarounds["off_block_delay_min"].median()), 2
            ),
        }

    def save(self, directory: Path) -> None:
        directory.mkdir(parents=True, exist_ok=True)
        self.turnarounds.to_csv(directory / "turnarounds.csv", index=False)
        self.milestones.to_csv(directory / "milestones.csv", index=False)

    @classmethod
    def load(cls, directory: Path) -> TurnaroundDataset:
        turnarounds = pd.read_csv(
            directory / "turnarounds.csv",
            parse_dates=[
                "scheduled_on_block",
                "scheduled_off_block",
                "actual_on_block",
                "actual_off_block",
                "ctot",
            ],
        )
        milestones = pd.read_csv(
            directory / "milestones.csv",
            parse_dates=["planned_start", "planned_end", "actual_start", "actual_end"],
        )
        turnarounds["flight_date"] = pd.to_datetime(turnarounds["flight_date"]).dt.date
        for frame in (turnarounds, milestones):
            for column in frame.columns:
                if pd.api.types.is_datetime64_any_dtype(frame[column]):
                    frame[column] = pd.to_datetime(frame[column], utc=True)
        return cls(turnarounds=turnarounds, milestones=milestones)


def _weather_for_day(rng: np.random.Generator, day: pd.Timestamp) -> dict[str, float]:
    month = day.month
    # Kışın daha kötü hava; yazın daha iyi. Bu bir mevsimsel oyuncak modeldir.
    seasonal = 0.18 + 0.16 * np.cos(2 * np.pi * (month - 1) / 12)
    weather = float(np.clip(rng.normal(seasonal, 0.18), 0.0, 1.0))
    if rng.random() < 0.08:
        weather = float(np.clip(weather + 0.30, 0.0, 1.0))
    wind = float(np.clip(4 + 22 * weather + rng.normal(0, 3), 1, 45))
    visibility = float(np.clip(12 - 8 * weather + rng.normal(0, 1), 1.5, 15))
    temperature = float(
        np.clip(15 - 10 * np.cos(2 * np.pi * (month - 1) / 12) + rng.normal(0, 3), -8, 38)
    )
    return {
        "weather_score": weather,
        "wind_kt": wind,
        "visibility_km": visibility,
        "temperature_c": temperature,
    }


def _deicing_probability(month: int) -> float:
    if month in (1, 2):
        return 0.22
    if month == 3:
        return 0.08
    if month in (11, 12):
        return 0.13
    if month == 10:
        return 0.015
    return 0.0


def _choose_aircraft(rng: np.random.Generator, stand: StandSpec) -> str:
    wide_codes = [code for code, spec in AIRCRAFT.items() if spec.wide]
    narrow_codes = [code for code, spec in AIRCRAFT.items() if not spec.wide]
    codes = wide_codes + narrow_codes if stand.wide else narrow_codes
    weights = np.array([0.55 if AIRCRAFT[code].wide else 0.45 for code in codes], dtype=float)
    weights = weights / weights.sum()
    return str(rng.choice(codes, p=weights))


def _choose_airline(rng: np.random.Generator) -> str:
    codes = list(AIRLINE_WEIGHTS)
    weights = np.array([AIRLINE_WEIGHTS[code] for code in codes], dtype=float)
    weights = weights / weights.sum()
    return str(rng.choice(codes, p=weights))


def _active_turnarounds(
    starts: np.ndarray,
    ends: np.ndarray,
    cutoffs: np.ndarray,
) -> np.ndarray:
    """Count scheduled turnarounds active at each cutoff.

    This is observable from the AODB stand plan at prediction time. It is
    computed from scheduled times only, so it cannot leak the future.
    """

    counts = np.empty(len(cutoffs), dtype=np.int16)
    for index, cutoff in enumerate(cutoffs):
        counts[index] = np.count_nonzero((starts <= cutoff) & (ends >= cutoff))
    return counts


def generate_dataset(
    days: int = DEFAULT_DAYS,
    flights_per_day: int = DEFAULT_FLIGHTS_PER_DAY,
    seed: int = 20261026,
    end_date: str = END_DATE,
) -> TurnaroundDataset:
    """Generate a reproducible synthetic airport operations dataset."""

    if days < 10:
        raise ValueError("days must be at least 10")
    if flights_per_day < 5:
        raise ValueError("flights_per_day must be at least 5")

    rng = np.random.default_rng(seed)
    end = pd.Timestamp(end_date, tz="UTC")
    days_index = pd.date_range(end=end, periods=days, freq="D", tz="UTC")
    rows: list[dict[str, object]] = []
    flight_sequence = 0

    for day in days_index:
        weather = _weather_for_day(rng, day)
        day_flights = int(rng.poisson(flights_per_day))
        deicing_probability = _deicing_probability(day.month)

        for _ in range(day_flights):
            flight_sequence += 1
            stand = STANDS[int(rng.integers(0, len(STANDS)))]
            aircraft_code = _choose_aircraft(rng, stand)
            aircraft = AIRCRAFT[aircraft_code]
            airline = _choose_airline(rng)
            reliability = AIRLINES[airline]

            local_minute = int(rng.integers(3 * 60, 23 * 60))
            scheduled_on_block = day + timedelta(minutes=local_minute)
            load_factor = float(np.clip(rng.normal(0.78, 0.12), 0.45, 0.98))
            pax = int(round(aircraft.seats * load_factor))
            bags = int(round(pax * float(np.clip(rng.normal(0.85, 0.15), 0.4, 1.4))))
            deicing = bool(rng.random() < deicing_probability)
            taxi_out = int(rng.integers(10, 23))
            turnaround_scale = float(rng.uniform(0.90, 1.15))
            planned_turn = (
                aircraft.base_turnaround_min * turnaround_scale
                + pax * 0.03
                + (12 if stand.remote else 0)
            )
            planned_turn = float(round(planned_turn / 5) * 5)
            scheduled_off_block = scheduled_on_block + timedelta(minutes=planned_turn)

            ctot: pd.Timestamp | None = None
            if rng.random() < 0.58:
                ctot_offset = taxi_out + float(rng.normal(0, 15))
                ctot = scheduled_off_block + timedelta(minutes=max(-10.0, ctot_offset))

            flight_date = day.date()
            flight_key = (
                f"IST-{day:%Y%m%d}-{airline}{int(rng.integers(100, 9999)):04d}"
            )
            rows.append(
                {
                    "turnaround_id": f"TURN-{day:%Y%m%d}-{flight_sequence:05d}",
                    "flight_key": flight_key,
                    "flight_date": flight_date,
                    "airline": airline,
                    "aircraft_type": aircraft_code,
                    "seats": aircraft.seats,
                    "stand_id": stand.stand_id,
                    "pier": stand.pier,
                    "is_remote": stand.remote,
                    "wide": stand.wide,
                    "pax": pax,
                    "bags": bags,
                    "deicing": deicing,
                    **weather,
                    "scheduled_on_block": scheduled_on_block,
                    "scheduled_off_block": scheduled_off_block,
                    "taxi_out_min": taxi_out,
                    "ctot": ctot,
                    "planned_turnaround_min": planned_turn,
                    "_reliability": reliability,
                }
            )

    frame = pd.DataFrame(rows)
    starts = frame["scheduled_on_block"].astype("int64").to_numpy()
    ends = frame["scheduled_off_block"].astype("int64").to_numpy()
    cutoffs = (
        frame["scheduled_off_block"] - pd.Timedelta(minutes=PREDICTION_HORIZON_MIN)
    ).astype("int64").to_numpy()
    frame["active_turnarounds_at_cutoff"] = _active_turnarounds(starts, ends, cutoffs)

    milestone_rows: list[dict[str, object]] = []
    actual_on_blocks: list[pd.Timestamp] = []
    actual_off_blocks: list[pd.Timestamp] = []

    for row in frame.to_dict("records"):
        scheduled_on = pd.Timestamp(row["scheduled_on_block"])
        planned_turn = float(row["planned_turnaround_min"])
        weather_score = float(row["weather_score"])
        reliability = float(row["_reliability"])
        active = int(row["active_turnarounds_at_cutoff"])
        load_pressure = max(0, active - 8) / 10
        deicing = bool(row["deicing"])
        load_factor = float(row["pax"]) / max(1, int(row["seats"]))

        on_block_delay = float(
            np.clip(
                rng.normal(
                    1.5
                    + 15 * weather_score
                    + 9 * reliability
                    + 2.0 * load_pressure
                    + (4 if deicing else 0),
                    9,
                ),
                -12,
                75,
            )
        )
        actual_on = scheduled_on + timedelta(minutes=on_block_delay)

        duration_log_bias = (
            -0.075
            + 0.22 * weather_score
            + 0.11 * reliability
            + 0.08 * load_pressure
            + 0.10 * (load_factor - 0.75)
            + (0.10 if deicing else 0)
        )
        # Erken/geç gelişin bir kısmı ekip tarafından telafi edilebilir.
        duration_log_bias -= min(0.12, max(0.0, on_block_delay / 180))

        disruption_code: str | None = None
        disruption_min = 0.0
        if rng.random() < 0.06:
            disruption_code = str(
                rng.choice(["CLEANING", "CATERING", "BAGGAGE", "FUELING", "BOARDING"])
            )
            disruption_min = float(rng.uniform(10, 35))

        planned_cursor = scheduled_on
        actual_cursor = actual_on
        for code, share in MILESTONE_SHARES:
            planned_duration = planned_turn * share
            if code == "ON_BLOCK":
                planned_start = planned_end = scheduled_on
                actual_start = actual_end = actual_on
                actual_duration = 0.0
            else:
                planned_start = planned_cursor
                planned_end = planned_cursor + timedelta(minutes=planned_duration)
                factor = float(np.exp(duration_log_bias + rng.normal(0, 0.10)))
                actual_duration = planned_duration * factor
                if disruption_code == code:
                    actual_duration += disruption_min
                actual_start = actual_cursor
                actual_end = actual_cursor + timedelta(minutes=actual_duration)
                planned_cursor = planned_end
                actual_cursor = actual_end

            milestone_rows.append(
                {
                    "turnaround_id": row["turnaround_id"],
                    "code": code,
                    "sequence": MILESTONE_SEQUENCE[code],
                    "planned_start": planned_start,
                    "planned_end": planned_end,
                    "actual_start": actual_start,
                    "actual_end": actual_end,
                    "planned_duration_min": round(
                        (planned_end - planned_start).total_seconds() / 60, 3
                    ),
                    "actual_duration_min": round(actual_duration, 3),
                }
            )

        actual_off = actual_cursor
        actual_on_blocks.append(actual_on)
        actual_off_blocks.append(actual_off)

    frame["actual_on_block"] = actual_on_blocks
    frame["actual_off_block"] = actual_off_blocks
    frame["off_block_delay_min"] = (
        frame["actual_off_block"] - frame["scheduled_off_block"]
    ).dt.total_seconds() / 60
    frame["late"] = (frame["off_block_delay_min"] >= LABEL_THRESHOLD_MIN).astype(int)
    frame = frame.drop(columns=["_reliability"])

    milestones = pd.DataFrame(milestone_rows)
    return TurnaroundDataset(turnarounds=frame, milestones=milestones)


def main() -> None:
    from .config import DEFAULT_DATA_DIR

    dataset = generate_dataset()
    dataset.save(DEFAULT_DATA_DIR)
    for key, value in dataset.summary().items():
        print(f"{key}: {value}")


if __name__ == "__main__":
    main()
