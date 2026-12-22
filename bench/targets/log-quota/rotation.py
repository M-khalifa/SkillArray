import re
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

from sizes import format_age, format_size, parse_age, parse_size


@dataclass(frozen=True)
class Policy:
    max_size: int
    keep: int
    max_age: Optional[int]
    compress_from: int


def policy_from_config(cfg: dict) -> Policy:
    keep = cfg["keep"]
    compress_from = cfg.get("compress_from", 2)
    if keep < 1:
        raise ValueError("keep must be at least 1")
    if compress_from < 1:
        raise ValueError("compress_from must be at least 1")
    max_age = cfg.get("max_age")
    return Policy(
        max_size=parse_size(cfg["max_size"]),
        keep=keep,
        max_age=None if max_age is None else parse_age(max_age),
        compress_from=compress_from,
    )


def rotated_name(base: str, index: int, gzipped: bool) -> str:
    return f"{base}.{index}.gz" if gzipped else f"{base}.{index}"


def parse_rotated(base: str, name: str) -> Optional[Tuple[int, bool]]:
    match = re.fullmatch(re.escape(base) + r"\.([1-9][0-9]*)(\.gz)?", name)
    if match is None:
        return None
    return int(match.group(1)), match.group(2) is not None


def split_entries(base: str, entries: List[dict]):
    active = None
    rotated = []
    for entry in entries:
        if entry["name"] == base:
            active = entry
            continue
        parsed = parse_rotated(base, entry["name"])
        if parsed is not None:
            rotated.append((parsed[0], parsed[1], entry))
    return active, rotated


def plan_rotation(base: str, entries: List[dict], policy: Policy, now: float) -> List[Dict]:
    active, rotated = split_entries(base, entries)
    rotating = active is not None and active["size"] >= policy.max_size
    shift = 1 if rotating else 0

    rotated.sort(key=lambda item: item[0])
    deletes = []
    survivors = []
    for index, gzipped, entry in rotated:
        too_old = policy.max_age is not None and now - entry["mtime"] > policy.max_age
        if too_old or index + shift > policy.keep:
            deletes.append({"op": "delete", "name": entry["name"], "size": entry["size"]})
        else:
            survivors.append((index, gzipped, entry))

    ops = list(reversed(deletes))
    for index, gzipped, entry in survivors:
        new_index = index + shift
        name = entry["name"]
        if rotating:
            name = rotated_name(base, new_index, gzipped)
            ops.append({"op": "rename", "src": entry["name"], "dst": name})
        if new_index >= policy.compress_from and not gzipped:
            ops.append({"op": "compress", "name": name})

    if rotating:
        ops.append({"op": "rename", "src": base, "dst": rotated_name(base, 1, False)})
        if 1 >= policy.compress_from:
            ops.append({"op": "compress", "name": rotated_name(base, 1, False)})
        ops.append({"op": "create", "name": base})
    return ops


def summarize_plan(ops: List[Dict]) -> Dict[str, int]:
    counts: Dict[str, int] = {}
    for op in ops:
        counts[op["op"]] = counts.get(op["op"], 0) + 1
    return counts


def deleted_bytes(ops: List[Dict]) -> int:
    return sum(op["size"] for op in ops if op["op"] == "delete")


def describe_policy(policy: Policy) -> str:
    parts = [
        f"rotate at {format_size(policy.max_size)}",
        f"keep {policy.keep}",
        f"compress from .{policy.compress_from}",
    ]
    if policy.max_age is not None:
        parts.append(f"max age {format_age(policy.max_age)}")
    return ", ".join(parts)


def next_index(base: str, entries: List[dict]) -> int:
    _, rotated = split_entries(base, entries)
    return max((index for index, _, _ in rotated), default=0) + 1


def age_of(entry: dict, now: float) -> float:
    return now - entry["mtime"]


def validate_entries(entries: List[dict]) -> None:
    seen = set()
    for entry in entries:
        for key in ("name", "size", "mtime"):
            if key not in entry:
                raise KeyError(f"entry is missing {key}: {entry!r}")
        if entry["name"] in seen:
            raise ValueError(f"duplicate entry: {entry['name']}")
        seen.add(entry["name"])
