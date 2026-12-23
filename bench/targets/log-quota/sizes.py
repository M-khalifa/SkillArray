import re
from decimal import Decimal

_SIZE_UNITS = {
    "B": 1,
    "KB": 1000,
    "MB": 1000**2,
    "GB": 1000**3,
    "KiB": 1024,
    "MiB": 1024**2,
    "GiB": 1024**3,
}
_AGE_UNITS = {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 7 * 86400}
_SIZE_RE = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|KiB|MiB|GiB)\s*$")
_AGE_RE = re.compile(r"^\s*(\d+)\s*([smhdw])\s*$")


def parse_size(text):
    if not isinstance(text, str):
        raise TypeError(f"size must be a string, got {type(text).__name__}")
    match = _SIZE_RE.match(text)
    if match is None:
        raise ValueError(f"invalid size: {text!r}")
    return int(round(Decimal(match.group(1)) * _SIZE_UNITS[match.group(2)]))


def parse_age(text):
    if not isinstance(text, str):
        raise TypeError(f"age must be a string, got {type(text).__name__}")
    match = _AGE_RE.match(text)
    if match is None:
        raise ValueError(f"invalid age: {text!r}")
    return int(match.group(1)) * _AGE_UNITS[match.group(2)]


def format_size(nbytes):
    for unit in ("GB", "MB", "KB"):
        factor = _SIZE_UNITS[unit]
        if nbytes >= factor:
            value = round(nbytes / factor, 1)
            return f"{value:g}{unit}"
    return f"{nbytes}B"


def is_valid_size(text):
    try:
        parse_size(text)
    except (TypeError, ValueError):
        return False
    return True


def total_size(texts):
    return sum(parse_size(t) for t in texts)


def format_age(seconds):
    for unit in ("w", "d", "h", "m"):
        factor = _AGE_UNITS[unit]
        if seconds >= factor and seconds % factor == 0:
            return f"{seconds // factor}{unit}"
    return f"{seconds}s"


def largest_size(texts):
    sizes = [parse_size(t) for t in texts]
    return max(sizes) if sizes else 0


def parse_size_list(text):
    parts = [p for p in text.split(",") if p.strip()]
    return [parse_size(p) for p in parts]
