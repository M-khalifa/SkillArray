// Word wrapping and trimming helpers for plain text.

function assertWidth(width) {
  if (!Number.isInteger(width) || width < 1) {
    throw new RangeError("width must be a positive integer");
  }
}

const len = (s) => Array.from(s).length;

function wrapParagraph(paragraph, width) {
  const words = paragraph.split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";
  for (let word of words) {
    while (len(word) > width) {
      if (current) {
        lines.push(current);
        current = "";
      }
      const points = Array.from(word);
      lines.push(points.slice(0, width).join(""));
      word = points.slice(width).join("");
    }
    if (current === "") {
      current = word;
    } else if (len(current) + 1 + len(word) <= width) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) {
    lines.push(current);
  }
  return lines.join("\n");
}

export function wrap(text, width) {
  assertWidth(width);
  return String(text)
    .split(/\n\s*\n/)
    .filter((p) => p.trim() !== "")
    .map((p) => wrapParagraph(p, width))
    .join("\n\n");
}

export function indent(text, prefix) {
  return text
    .split("\n")
    .map((line) => (line === "" || line === "\r" ? line : prefix + line))
    .join("\n");
}

export function truncate(text, max) {
  if (!Number.isInteger(max) || max < 3) {
    throw new RangeError("max must be an integer of at least 3");
  }
  const points = Array.from(text);
  if (points.length <= max) {
    return text;
  }
  return `${points.slice(0, max - 3).join("").trimEnd()}...`;
}

export function countLines(text, width) {
  const wrapped = wrap(text, width);
  return wrapped === "" ? 0 : wrapped.split("\n").length;
}
