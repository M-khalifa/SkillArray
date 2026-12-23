"""Minimal CSV reader and writer."""
from typing import Dict, List


def parse(text: str, delimiter: str = ",") -> List[List[str]]:
    if text.startswith("\ufeff"):
        text = text[1:]
    rows: List[List[str]] = []
    row: List[str] = []
    field: List[str] = []
    in_quotes = False
    quoted = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_quotes:
            if ch == '"':
                if i + 1 < n and text[i + 1] == '"':
                    field.append('"')
                    i += 1
                else:
                    in_quotes = False
            else:
                field.append(ch)
        elif ch == '"':
            in_quotes = True
            quoted = True
        elif ch == delimiter:
            row.append("".join(field))
            field = []
        elif ch in "\r\n":
            if ch == "\r" and i + 1 < n and text[i + 1] == "\n":
                i += 1
            row.append("".join(field))
            rows.append(row)
            row = []
            field = []
            quoted = False
        else:
            field.append(ch)
        i += 1
    if in_quotes:
        raise ValueError("unterminated quoted field")
    if field or row or quoted:
        row.append("".join(field))
        rows.append(row)
    return rows


def read_records(text: str, delimiter: str = ",") -> List[Dict[str, str]]:
    rows = parse(text, delimiter)
    if not rows:
        return []
    header = rows[0]
    records = []
    for number, row in enumerate(rows[1:], start=2):
        if len(row) < len(header):
            raise ValueError(f"line {number}: expected {len(header)} fields, got {len(row)}")
        records.append(dict(zip(header, row)))
    return records


def _quote(value: str, delimiter: str) -> str:
    if delimiter in value or '"' in value:
        return '"' + value.replace('"', '""') + '"'
    return value


def write(rows: List[List[str]], delimiter: str = ",") -> str:
    if not rows:
        return ""
    lines = [delimiter.join(_quote(str(v), delimiter) for v in row) for row in rows]
    return "\r\n".join(lines) + "\r\n"


def write_records(records: List[Dict[str, str]], columns: List[str], delimiter: str = ",") -> str:
    rows = [columns]
    for record in records:
        rows.append([record.get(c, "") for c in columns])
    return write(rows, delimiter)
