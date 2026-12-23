"""Weighted course grades."""
from decimal import ROUND_HALF_UP, Decimal, localcontext
from fractions import Fraction
from typing import Dict, List, Optional

LETTERS = [(90, "A"), (80, "B"), (70, "C"), (60, "D")]


def _check_score(score: Optional[Decimal]) -> Optional[Decimal]:
    if score is None:
        return None
    if score.is_nan() or not Decimal(0) <= score <= Decimal(100):
        raise ValueError(f"score out of range: {score}")
    return score


def category_average(
    scores: List[Optional[Decimal]], drop_lowest: int = 0
) -> Optional[Decimal]:
    present = [s for s in (_check_score(x) for x in scores) if s is not None]
    if drop_lowest < 0:
        raise ValueError("drop_lowest must not be negative")
    if drop_lowest and len(present) > drop_lowest:
        present = sorted(present)[drop_lowest:]
    if not present:
        return None
    return sum(present, Decimal(0)) / len(present)


def course_grade(categories: Dict[str, dict]) -> Optional[Decimal]:
    weighted = Fraction(0)
    total_weight = Fraction(0)
    for name, cat in categories.items():
        weight = Decimal(str(cat["weight"]))
        if not weight.is_finite() or weight < 0:
            raise ValueError(f"invalid weight in {name}")
        average = category_average(cat["scores"], cat.get("drop_lowest", 0))
        if average is None:
            continue
        weighted += Fraction(weight) * _exact_average(cat["scores"], cat.get("drop_lowest", 0))
        total_weight += Fraction(weight)
    if total_weight == 0:
        return None
    mean = weighted / total_weight
    with localcontext() as ctx:
        ctx.prec = 60
        return Decimal(mean.numerator) / Decimal(mean.denominator)


def _exact_average(scores: List[Optional[Decimal]], drop_lowest: int) -> Fraction:
    present = sorted(Fraction(s) for s in scores if s is not None)
    if drop_lowest and len(present) > drop_lowest:
        present = present[drop_lowest:]
    return sum(present, Fraction(0)) / len(present)


def round_half_up(value: Decimal, places: int = 1) -> Decimal:
    return value.quantize(Decimal(1).scaleb(-places), rounding=ROUND_HALF_UP)


def letter_grade(score: Decimal) -> str:
    rounded = round_half_up(score, 0)
    for floor, letter in LETTERS:
        if rounded >= floor:
            return letter
    return "F"


def report(categories: Dict[str, dict]) -> str:
    grade = course_grade(categories)
    if grade is None:
        return "no grades yet"
    return f"{round_half_up(grade, 1)} ({letter_grade(grade)})"
