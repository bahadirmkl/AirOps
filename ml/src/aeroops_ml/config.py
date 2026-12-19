"""Shared domain constants and paths for the AeroOps ML project."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path

ML_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_DATA_DIR = ML_ROOT / "data" / "processed"
DEFAULT_ARTIFACT_DIR = ML_ROOT / "artifacts"
DEFAULT_REPORT_DIR = ML_ROOT / "reports"

RANDOM_SEED = 20261026
END_DATE = "2026-10-25"
LABEL_THRESHOLD_MIN = 15
PREDICTION_HORIZON_MIN = 30

# --- Operasyonel eşik politikası ---------------------------------------
#
# Eşik, teknik bir "0.5" değil bir karar kuralıdır. Bir gecikmeyi kaçırmanın
# (ekip zamanında müdahale etmez, uçak slotunu kaybeder) maliyeti, gereksiz
# eskalasyonun (boşuna ekip yönlendirme) maliyetinden yüksektir.
#
# Saf maliyet oranı tek başına yeterli değildir: maliyeti minimize etmek
# "uçuşların neredeyse tamamını işaretle" noktasına kayabilir ve vardiya
# amirinin kapasitesini aşar. Bu yüzden cost_optimal politikası bir eskalasyon
# kapasitesi (alarm oranı) sınırıyla birlikte çalışır: sınır içinde maliyeti
# en düşük nokta seçilir. Oran ve kapasite sentetik senaryo varsayımlarıdır;
# gerçek havayolu/havalimanı verisiyle yeniden türetilmelidir.
POLICY_MISS_COST = 8.0
POLICY_FALSE_ALARM_COST = 1.0
POLICY_MAX_ALERT_RATE = 0.20
POLICY_RECALL_FLOOR = 0.85

DEFAULT_RISK_POLICY = "cost_optimal"
RISK_POLICIES: tuple[str, ...] = ("cost_optimal", "high_recall", "balanced")
POLICY_LABELS: dict[str, str] = {
    "cost_optimal": "maliyet-optimal",
    "high_recall": "yüksek yakalama",
    "balanced": "dengeli",
}

# Kalibrasyon: servis edilen model, zaman serisi fold'larından oluşan bir
# topluluktur; her fold modelinin kendi kalibratörü o fold'un ayrılmış
# parçasında eğitilir. Yöntem (sigmoid/izotonik) validation döneminde
# karşılaştırılıp seçilir. İzotonik daha esnektir; sigmoid daha yumuşak ve
# az örnekte daha kararlıdır.
CALIBRATION_METHODS: tuple[str, ...] = ("sigmoid", "isotonic")
CALIBRATION_CV_SPLITS = 5
CALIBRATION_ECE_BINS = 10

# --- Drift izleme -------------------------------------------------------
#
# Eğitim zamanında özellik/olasılık dağılımlarının referansı saklanır; canlı
# tahmin trafiği bu referansla karşılaştırılır. Özellik ve tahmin kayması PSI
# (population stability index) ile ölçülür; kalibrasyon ise gecikmeli etiketler
# olgunlaştıkça Brier ve ECE ile izlenir.
DRIFT_WINDOW = 500
DRIFT_PENDING_LIMIT = 2000
# PSI küçük örneklemde güvenilmezdir: 3 gözlemle tek bir kategori farkı bile
# onlarca puanlık "kayma" üretir. Bu eşiklerin altında izleme sayı üretir ama
# durum "insufficient" kalır ve alarm tetiklemez.
DRIFT_MIN_OBSERVATIONS = 30
DRIFT_MIN_FEATURE_SAMPLES = 20
DRIFT_REFERENCE_QUANTILES: tuple[float, ...] = (0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9)
DRIFT_TOP_CATEGORIES = 20
DRIFT_PSI_WATCH = 0.10
DRIFT_PSI_ALERT = 0.25
DRIFT_MEAN_SHIFT_WATCH = 0.75
DRIFT_MIN_LABELS = 40
DRIFT_ECE_ALERT = 0.10
DRIFT_BRIER_MULTIPLIER = 1.50
DRIFT_TOP_FEATURES = 5

# Sekiz adımlı turnaround. Süreler, uçak tipine göre ölçeklenen paylardır.
MILESTONE_SHARES: tuple[tuple[str, float], ...] = (
    ("ON_BLOCK", 0.0),
    ("DEBOARDING", 0.10),
    ("CLEANING", 0.12),
    ("CATERING", 0.14),
    ("BAGGAGE", 0.18),
    ("FUELING", 0.16),
    ("BOARDING", 0.22),
    ("OFF_BLOCK", 0.08),
)
MILESTONE_CODES = tuple(code for code, _ in MILESTONE_SHARES)
MILESTONE_SEQUENCE = {code: index for index, code in enumerate(MILESTONE_CODES)}


@dataclass(frozen=True)
class AircraftSpec:
    seats: int
    base_turnaround_min: int
    wide: bool


AIRCRAFT: dict[str, AircraftSpec] = {
    "A320": AircraftSpec(seats=180, base_turnaround_min=75, wide=False),
    "A321": AircraftSpec(seats=220, base_turnaround_min=85, wide=False),
    "B738": AircraftSpec(seats=189, base_turnaround_min=80, wide=False),
    "B77W": AircraftSpec(seats=349, base_turnaround_min=130, wide=True),
    "A350": AircraftSpec(seats=315, base_turnaround_min=125, wide=True),
    "B789": AircraftSpec(seats=290, base_turnaround_min=120, wide=True),
    "A330": AircraftSpec(seats=290, base_turnaround_min=115, wide=True),
}

# Havayolu kimlikleri sentetiktir; performans değerleri gerçek havayolu
# istatistikleri değildir.
AIRLINES: dict[str, float] = {
    "TK": -0.08,
    "PC": 0.12,
    "XQ": 0.05,
    "VF": 0.18,
    "AJ": 0.08,
    "BA": 0.00,
    "LH": -0.03,
    "SU": 0.12,
    "EK": 0.02,
    "QR": -0.02,
}
AIRLINE_WEIGHTS: dict[str, float] = {
    "TK": 0.28,
    "PC": 0.15,
    "XQ": 0.10,
    "VF": 0.09,
    "AJ": 0.07,
    "BA": 0.06,
    "LH": 0.06,
    "SU": 0.06,
    "EK": 0.07,
    "QR": 0.06,
}


@dataclass(frozen=True)
class StandSpec:
    stand_id: str
    pier: str
    wide: bool
    remote: bool


def _build_stands() -> tuple[StandSpec, ...]:
    stands: list[StandSpec] = []
    for pier, count in (("A", 8), ("B", 8), ("C", 6), ("D", 2)):
        for index in range(1, count + 1):
            stands.append(
                StandSpec(
                    stand_id=f"{pier}{index:02d}",
                    pier=pier,
                    wide=index <= 2,
                    remote=False,
                )
            )
    for index in range(1, 7):
        stands.append(
            StandSpec(
                stand_id=f"R{index:02d}",
                pier="R",
                wide=index <= 2,
                remote=True,
            )
        )
    return tuple(stands)


STANDS = _build_stands()

# Sentetik veri üretiminde kullanılan varsayılanlar.
DEFAULT_DAYS = 90
DEFAULT_FLIGHTS_PER_DAY = 75
DEFAULT_TEST_FRACTION = 0.20
DEFAULT_VALIDATION_FRACTION = 0.15

PREDICTION_HORIZON = timedelta(minutes=PREDICTION_HORIZON_MIN)
