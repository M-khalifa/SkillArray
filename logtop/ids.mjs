// Request/session/job style identifiers found in log text.

const MAX_IDS_PER_LINE = 5;
const ID_RE = /(?<![A-Za-z0-9])(request|req|trace|correlation|session|job|user|order|txn|transaction|task|tenant|customer|device)[_-]?id["']?\s*[=:]\s*["']?([A-Za-z0-9][\w.@:-]{3,63})/gi;

// Session ids are secrets: they are only returned with `sessions` (clock-offset matching), never for listing.
function extractIds(text, { sessions = false } = {}) {
  const out = [];
  for (const m of text.matchAll(ID_RE)) {
    if (!sessions && m[1].toLowerCase() === 'session') continue;
    const v = m[2].replace(/[.:-]+$/, '');
    if (v.length >= 4 && !out.includes(v)) {
      out.push(v);
      if (out.length >= MAX_IDS_PER_LINE) break;
    }
  }
  return out;
}

export { extractIds };
