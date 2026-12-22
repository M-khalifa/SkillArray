export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let inQuotes = false;

  const endField = () => {
    row.push(field);
    field = "";
    quoted = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "" && !quoted) {
      inQuotes = true;
      quoted = true;
    } else if (ch === ",") {
      endField();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      if (row.length === 0 && field === "" && !quoted) {
        continue;
      }
      endField();
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new SyntaxError("unterminated quoted field");
  }
  if (row.length > 0) {
    endField();
    rows.push(row);
  }
  return rows;
}

export function toRecords(rows) {
  if (rows.length === 0) {
    return [];
  }
  const header = rows[0];
  const seen = new Set();
  for (const name of header) {
    if (name === "") {
      throw new Error("header names must not be empty");
    }
    if (seen.has(name)) {
      throw new Error(`repeated header name: ${name}`);
    }
    seen.add(name);
  }
  return rows.slice(1).map((cells) => {
    const record = Object.create(null);
    header.forEach((name, index) => {
      record[name] = index < cells.length ? cells[index] : "";
    });
    return record;
  });
}

export function countFields(rows) {
  return rows.reduce((sum, row) => sum + row.length, 0);
}

export function columnNames(rows) {
  return rows.length === 0 ? [] : [...rows[0]];
}

function needsQuotes(value) {
  return /[",\n\r]/.test(value) || value !== value.trim();
}

export function stringifyCsv(rows) {
  return rows
    .map((row) =>
      row
        .map((value) =>
          needsQuotes(value) || (row.length === 1 && value === "")
            ? `"${value.replaceAll('"', '""')}"`
            : value,
        )
        .join(","),
    )
    .join("\n");
}

export function selectColumns(records, names) {
  return records.map((record) => {
    const picked = {};
    for (const name of names) {
      if (!Object.hasOwn(record, name)) {
        throw new Error(`missing column: ${name}`);
      }
      picked[name] = record[name];
    }
    return picked;
  });
}
