"""Scale recipes and convert kitchen units."""
import re
from fractions import Fraction
from typing import Dict, List, Optional

ML_PER_UNIT = {
    "tsp": Fraction(5),
    "tbsp": Fraction(15),
    "cup": Fraction(240),
    "ml": Fraction(1),
    "l": Fraction(1000),
}
G_PER_UNIT = {
    "g": Fraction(1),
    "kg": Fraction(1000),
    "oz": Fraction(2835, 100),
    "lb": Fraction(2835, 100) * 12,
}
UNITS = set(ML_PER_UNIT) | set(G_PER_UNIT)
LINE_RE = re.compile(r"^(\d+\s+\d+/\d+|\d+/\d+|\d+(?:\.\d+)?)\s+(.*)$")
QUANTITY_RE = re.compile(r"^(?:(\d+)\s+)?(\d+)/(\d+)$|^\d+(?:\.\d+)?$")


def parse_quantity(text: str) -> Fraction:
    match = QUANTITY_RE.match(text.strip())
    if not match:
        raise ValueError(f"invalid quantity: {text!r}")
    if match.group(3) is None:
        return Fraction(text.strip())
    if int(match.group(3)) == 0:
        raise ValueError(f"invalid quantity: {text!r}")
    return int(match.group(1) or 0) + Fraction(int(match.group(2)), int(match.group(3)))


def parse_line(line: str) -> Dict[str, object]:
    match = LINE_RE.match(line.strip())
    if not match:
        raise ValueError(f"cannot read ingredient: {line!r}")
    qty = parse_quantity(match.group(1))
    rest = match.group(2).split(None, 1)
    if rest[0].lower() in UNITS and len(rest) == 2:
        return {"qty": qty, "unit": rest[0].lower(), "name": rest[1]}
    return {"qty": qty, "unit": None, "name": " ".join(rest)}


def convert(qty: Fraction, from_unit: str, to_unit: str) -> Fraction:
    for table in (ML_PER_UNIT, G_PER_UNIT):
        if from_unit in table and to_unit in table:
            return qty * table[from_unit] / table[to_unit]
    raise ValueError(f"cannot convert {from_unit} to {to_unit}")


def scale_recipe(recipe: dict, servings: int) -> dict:
    if servings <= 0:
        raise ValueError("servings must be positive")
    factor = servings // recipe["servings"]
    return {
        "servings": servings,
        "ingredients": [
            {**item, "qty": item["qty"] * factor} for item in recipe["ingredients"]
        ],
    }


def format_quantity(qty: Fraction) -> str:
    whole = int(qty)
    eighths = round((qty - whole) * 8)
    if whole == 0 and eighths == 0:
        return "a pinch"
    if eighths == 0:
        return str(whole)
    fraction = Fraction(eighths, 8)
    return str(fraction) if whole == 0 else f"{whole} {fraction}"


def best_unit(qty: Fraction, unit: Optional[str]) -> tuple:
    if unit == "ml" and qty >= 1000:
        return qty / 1000, "l"
    if unit == "g" and qty >= 1000:
        return qty / 1000, "kg"
    return qty, unit


def render(recipe: dict) -> List[str]:
    lines = [f"Serves {recipe['servings']}"]
    for item in recipe["ingredients"]:
        qty, unit = best_unit(item["qty"], item["unit"])
        label = f"{format_quantity(qty)} {unit} " if unit else f"{format_quantity(qty)} "
        lines.append(f"- {label}{item['name']}")
    return lines


if __name__ == "__main__":
    base = {
        "servings": 4,
        "ingredients": [parse_line(x) for x in ["1 1/2 cup flour", "2 eggs", "250 g butter"]],
    }
    print("\n".join(render(scale_recipe(base, 8))))
