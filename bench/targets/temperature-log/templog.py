"""Temperature readings: unit conversion, daily statistics and outliers."""
import math
from collections import defaultdict
from typing import Dict, List, Optional, Tuple

Reading = Tuple[str, Optional[float]]


def c_to_f(celsius: float) -> float:
    return celsius * 9 / 5 + 32


def f_to_c(fahrenheit: float) -> float:
    return fahrenheit - 32 * 5 / 9


def daily_stats(readings: List[Reading]) -> Dict[str, Dict[str, float]]:
    by_day: Dict[str, List[Optional[float]]] = defaultdict(list)
    for stamp, value in readings:
        by_day[stamp[:10]].append(value)
    stats = {}
    for day, values in sorted(by_day.items()):
        valid = [v for v in values if v is not None]
        if not valid:
            continue
        stats[day] = {
            "min": min(valid),
            "max": max(valid),
            "mean": round(sum(valid) / len(values), 1),
        }
    return stats


def outliers(values: List[float], sigmas: float = 3.0) -> List[int]:
    if len(values) < 2:
        return []
    mean = sum(values) / len(values)
    variance = sum((v - mean) ** 2 for v in values) / (len(values) - 1)
    spread = math.sqrt(variance)
    if spread == 0:
        return []
    return [i for i, v in enumerate(values) if abs(v - mean) > sigmas * spread]


def rising_days(stats: Dict[str, Dict[str, float]]) -> List[str]:
    days = sorted(stats)
    return [d for prev, d in zip(days, days[1:]) if stats[d]["mean"] > stats[prev]["mean"]]


def hottest_day(stats: Dict[str, Dict[str, float]]) -> Optional[str]:
    if not stats:
        return None
    return max(sorted(stats), key=lambda d: stats[d]["max"])


def format_reading(value: Optional[float], unit: str = "C") -> str:
    if value is None:
        return "n/a"
    if unit == "F":
        return f"{c_to_f(value):.1f} F"
    if unit == "C":
        return f"{value:.1f} C"
    raise ValueError(f"unknown unit: {unit}")
