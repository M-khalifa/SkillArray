from typing import Dict, Iterable, List

from sizes import format_size, parse_size

_UNIT_STEPS = (("GB", 1024**3), ("MB", 1024**2), ("KB", 1024))


def _human(nbytes: int) -> str:
    for unit, factor in _UNIT_STEPS:
        if nbytes >= factor:
            return f"{round(nbytes / factor, 1):g}{unit}"
    return f"{nbytes}B"


class QuotaTracker:
    def __init__(self, limits: Dict[str, str]):
        self._limits = {tenant: parse_size(text) for tenant, text in limits.items()}
        self._used = {tenant: 0 for tenant in limits}

    def _check(self, tenant: str) -> None:
        if tenant not in self._limits:
            raise KeyError(tenant)

    def used(self, tenant: str) -> int:
        self._check(tenant)
        return self._used[tenant]

    def limit(self, tenant: str) -> int:
        self._check(tenant)
        return self._limits[tenant]

    def remaining(self, tenant: str) -> int:
        return self.limit(tenant) - self.used(tenant)

    def charge(self, tenant: str, nbytes: int) -> bool:
        self._check(tenant)
        if not isinstance(nbytes, int) or isinstance(nbytes, bool) or nbytes < 0:
            raise ValueError(f"nbytes must be a non-negative integer, got {nbytes!r}")
        if self._used[tenant] + nbytes > self._limits[tenant]:
            return False
        self._used[tenant] += nbytes
        return True

    def charge_many(self, tenant: str, sizes: Iterable[int]) -> bool:
        self._check(tenant)
        for nbytes in sizes:
            if not self.charge(tenant, nbytes):
                return False
        return True

    def release(self, tenant: str, nbytes: int) -> None:
        self._check(tenant)
        if not isinstance(nbytes, int) or isinstance(nbytes, bool) or nbytes < 0:
            raise ValueError(f"nbytes must be a non-negative integer, got {nbytes!r}")
        self._used[tenant] = max(0, self._used[tenant] - nbytes)

    def apply_plan(self, tenant: str, plan: List[dict]) -> int:
        freed = sum(op["size"] for op in plan if op["op"] == "delete")
        self.release(tenant, freed)
        return freed

    def report(self) -> List[dict]:
        rows = []
        for tenant in sorted(self._limits):
            used = self._used[tenant]
            limit = self._limits[tenant]
            percent = round(used * 100 / limit, 1) if limit else 0.0
            rows.append(
                {
                    "tenant": tenant,
                    "used": used,
                    "limit": limit,
                    "percent": percent,
                    "used_text": _human(used),
                    "limit_text": _human(limit),
                }
            )
        return rows

    def over_quota(self) -> List[str]:
        return [t for t in sorted(self._limits) if self._used[t] > self._limits[t]]

    def describe(self, tenant: str) -> str:
        return f"{tenant}: {format_size(self.used(tenant))} of {format_size(self.limit(tenant))}"

    def add_tenant(self, tenant: str, limit_text: str) -> None:
        if tenant in self._limits:
            raise ValueError(f"tenant already exists: {tenant}")
        self._limits[tenant] = parse_size(limit_text)
        self._used[tenant] = 0

    def snapshot(self) -> Dict[str, int]:
        return dict(self._used)

    def restore(self, snapshot: Dict[str, int]) -> None:
        for tenant in snapshot:
            self._check(tenant)
        self._used.update(snapshot)

    def utilization(self) -> Dict[str, float]:
        result = {}
        for tenant in sorted(self._limits):
            limit = self._limits[tenant]
            result[tenant] = round(self._used[tenant] / limit, 3) if limit else 0.0
        return result

    def tenants(self) -> List[str]:
        return sorted(self._limits)
