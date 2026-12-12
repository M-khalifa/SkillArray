// Request/session/job style identifiers found in log text.

const MAX_IDS_PER_LINE = 5;
const ID_RE = /(?<![A-Za-z0-9])(?:request|req|trace|correlation|session|job|user|order|txn|transaction|task|tenant|customer|device)[_-]?id["']?\s*[=:]\s*["']?([A-Za-z0-9][\w.@:-]{3,63})/gi;

// Replaces the value of every `xxx_id=value` pair with <id>, keeping the key (for signature keys).
function normalizeIdValues(text) {
  return text.replace(ID_RE, (m, v) => `${m.slice(0, m.length - v.length)}<id>`);
}

function extractIds(text) {
  const out = [];
  for (const m of text.matchAll(ID_RE)) {
    const v = m[1].replace(/[.:-]+$/, '');
    if (v.length >= 4 && !out.includes(v)) {
      out.push(v);
      if (out.length >= MAX_IDS_PER_LINE) break;
    }
  }
  return out;
}

export { extractIds, normalizeIdValues };
