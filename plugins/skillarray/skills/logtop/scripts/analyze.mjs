// Post-scan analysis: time buckets, signature classes, ranking. Pure functions over scan state.
import { isoOf } from './formats.mjs';

const SEVERITY = { FATAL: 0, CRITICAL: 1, ERROR: 2, WARN: 3 };
const BUCKET_MS = 60000;
const MAX_BUCKETS = 2000;
const MIN_RANGE_BUCKETS = 4;
const BASELINE_SPAN = 0.6;
const BASELINE_MIN_COUNT = 4;
const NEW_AFTER = 0.25;
const SPIKE_FACTOR = 6;
const SPIKE_MIN = 10;
const ESCALATE_FACTOR = 4;
const BLAST_SHARE = 0.3;
const BLAST_MIN_HOSTS = 3;
const SEVERE_SHORT_SPAN = 0.25;
const BURST_MIN_COUNT = 5;
const BURST_FACTOR = 3;
const BURST_GAP_BUCKETS = 2;
const MAX_BURSTS = 20;
const MAX_BURST_LIST = 10;
const BURST_SIG_MIN = 3;
const QUIET_MIN_LINES = 5;
const QUIET_MIN_MS = 300000;
const QUIET_RANGE_SHARE = 0.1;
const MAX_QUIET_HOSTS = 20;
const CLOCK_MIN_SHARED = 3;
const CLOCK_MIN_MS = 1000;
const WHOLE_HOUR_TOLERANCE_MS = 2000;
const MAX_LINE_BUCKETS = 2000000;
const COVER_GAP_BUCKETS = 60;
const COVER_GAP_FACTOR = 3;
const BURST_MAX_SHARE = 0.2;
const BURST_MIN_BASELINE_MS = 1800000;
const PERIODIC_MIN_WINDOWS = 3;
const PERIODIC_PHASE_TOLERANCE = 0.2;
const PERIODIC_MIN_FILL = 0.6;
const PERIODIC_MIN_OWN_RUNS = 4;
const PERIODIC_CHANCE_MARGIN = 0.3;
const NEW_IN_RUN_PRIOR_RUNS = 1;
const MAX_SCHEDULES = 2;
const MAX_SCHEDULE_EPISODES = 200;
const PERIOD_CANDIDATE_REACH = 4;
const PAIR_MIN_GAP_MS = 20 * 3600000;
const PAIR_SIZE_RATIO = 1.5;
const PAIR_DURATION_RATIO = 2;
const BURST_SPIKE_FACTOR = 3;
const COVER_MIN_TICKS = 4;
const COVER_MAX_TICK_GAP_MS = 6 * 3600000;
const SPARSE_RANGE_FACTOR = 4;
const SPARSE_MIN_EXTRA_BUCKETS = 60;
const IDS_IMPLAUSIBLE_SHARE = 1 / 3;
const RARITY = { 'new-since-baseline': 0, anomaly: 1, intermittent: 2, unclassified: 2, baseline: 3 };

function newBuckets() {
  return { ms: BUCKET_MS, coarsened: 0, global: new Map(), lines: new Map(), sigMaps: new Set() };
}

function rebin(map, merge) {
  const entries = [...map];
  map.clear();
  for (const [k, v] of entries) {
    const nk = Math.floor(k / 2);
    const cur = map.get(nk);
    map.set(nk, cur === undefined ? v : merge(cur, v));
  }
}

function coarsen(b) {
  b.ms *= 2;
  b.coarsened += 1;
  rebin(b.global, (a, c) => ({ n: a.n + c.n, min: Math.min(a.min, c.min), max: Math.max(a.max, c.max) }));
  for (const m of b.sigMaps) rebin(m, (a, c) => a + c);
  rebin(b.lines, (a) => a);
}

// Marks the bucket of any timed line (error or not) as observed time.
function noteLineBucket(b, ts) {
  if (b.lines.size < MAX_LINE_BUCKETS) b.lines.set(Math.floor(ts / b.ms), 1);
}

// Adds one timed record to the shared global series and to the signature's own series.
function addToBuckets(b, sigMap, ts) {
  const k = Math.floor(ts / b.ms);
  sigMap.set(k, (sigMap.get(k) ?? 0) + 1);
  const g = b.global.get(k);
  if (g) {
    g.n += 1;
    if (ts < g.min) g.min = ts;
    if (ts > g.max) g.max = ts;
  } else b.global.set(k, { n: 1, min: ts, max: ts });
  while (sigMap.size > MAX_BUCKETS || b.global.size > MAX_BUCKETS) coarsen(b);
}

// Takes a dropped signature's records back out of the shared series (min/max of a bucket stay as they were).
function removeFromBuckets(b, sigMap) {
  for (const [k, n] of sigMap) {
    const g = b.global.get(k);
    if (!g) continue;
    g.n -= n;
    if (g.n <= 0) b.global.delete(k);
  }
}

function median(values) {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Median of a series of `total` buckets whose non-empty values are `vals`; the rest are zero.
function medianWithZeros(vals, total) {
  const zeros = Math.max(0, total - vals.length);
  if (zeros > total / 2) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const at = (i) => (i < zeros ? 0 : s[i - zeros]);
  const mid = total >> 1;
  return total % 2 ? at(mid) : (at(mid - 1) + at(mid)) / 2;
}

// Buckets that count as observed time: occupied ones plus empty ones in gaps no longer than the
// log's own typical gap (x3, at least COVER_GAP_BUCKETS). A longer hole is not observed time: a lone
// line a day after the rest does not make that day quiet.
// Ticks: runs of activity one bucket long (a heartbeat, a lone line). When most runs are ticks, at least COVER_MIN_TICKS,
// at most COVER_MAX_TICK_GAP_MS apart, their typical spacing counts as the log's gap, so the minutes inside one dense
// incident do not make a log that writes every few hours look unobserved. Dense runs with nothing between them do not count.
function tickGap(keys, ms) {
  const runs = [];
  for (const k of keys) {
    const r = runs[runs.length - 1];
    if (r && k - r.to <= BURST_GAP_BUCKETS) r.to = k;
    else runs.push({ from: k, to: k });
  }
  const ticks = runs.filter((r) => r.from === r.to);
  if (ticks.length < COVER_MIN_TICKS || ticks.length * 2 < runs.length) return 0;
  const gap = median(ticks.slice(1).map((r, i) => r.from - ticks[i].from));
  return gap * ms <= COVER_MAX_TICK_GAP_MS ? gap : 0;
}

function coveredBuckets(keys, ms) {
  if (keys.length === 0) return 0;
  const gaps = [];
  for (let i = 1; i < keys.length; i++) gaps.push(keys[i] - keys[i - 1]);
  const typical = Math.max(median(gaps), tickGap(keys, ms));
  const limit = Math.max(COVER_GAP_BUCKETS + 1, COVER_GAP_FACTOR * typical);
  let total = 1;
  for (const gap of gaps) total += gap <= limit ? gap : 1;
  return total;
}

function seriesStats(sig, ctx) {
  const q = [0, 0, 0, 0];
  const th = [0, 0, 0];
  const vals = [];
  let timed = 0;
  let peak = 0;
  for (const [k, n] of sig.buckets) {
    const f = Math.min(0.999999, Math.max(0, ((k + 0.5) * ctx.ms - ctx.start) / ctx.range));
    q[Math.floor(f * 4)] += n;
    th[Math.floor(f * 3)] += n;
    timed += n;
    vals.push(n);
    if (n > peak) peak = n;
  }
  return { q, th, timed, peak, medianAll: medianWithZeros(vals, Math.max(ctx.covered, vals.length)) };
}

function sumKeys(map, from, to) {
  let n = 0;
  for (const [k, v] of map) if (k >= from && k <= to) n += v;
  return n;
}

// Error episodes: buckets with error records, merged across gaps of at most BURST_GAP_BUCKETS.
function errorEpisodes(global) {
  const keys = [...global.keys()].sort((x, y) => x - y);
  const eps = [];
  for (const k of keys) {
    const n = global.get(k).n;
    const e = eps[eps.length - 1];
    if (e && k - e.to <= BURST_GAP_BUCKETS) {
      e.to = k;
      e.records += n;
      e.peak = Math.max(e.peak, n);
    } else eps.push({ from: k, to: k, records: n, peak: n });
  }
  return eps;
}

// A schedule: episodes that start at the same phase of one period. Candidate periods are the mean start spacings
// of nearby episodes; the best candidate has the most hit slots times the share of its own slots hit (so a second job
// at a half-period offset, or one extra incident, does not shrink the period). It is a schedule when it hits PERIODIC_MIN_FILL of the slots over the whole log range with
// PERIODIC_MIN_WINDOWS runs, or of the slots over its own first-to-last run with PERIODIC_MIN_OWN_RUNS runs
// (a job that runs only part of the log). Run length and record count do not matter.
function findSchedule(eps, startKey, endKey) {
  if (eps.length < PERIODIC_MIN_WINDOWS) return null;
  const list = eps.length > MAX_SCHEDULE_EPISODES ? eps.slice(0, MAX_SCHEDULE_EPISODES) : eps;
  const fit = (period, anchor) => {
    const tol = PERIODIC_PHASE_TOLERANCE * period;
    const slotOf = (k) => Math.round((k - anchor) / period);
    const members = list.filter((e) => Math.abs(e.from - anchor - slotOf(e.from) * period) <= tol);
    const hits = new Set(members.map((e) => slotOf(e.from))).size;
    const own = members.length ? slotOf(members[members.length - 1].from) - slotOf(members[0].from) + 1 : 1;
    return { members, hits, period, score: (hits * hits) / own };
  };
  const candidates = new Set();
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < Math.min(list.length, i + 1 + PERIOD_CANDIDATE_REACH); j++) {
      // the spacing over j - i runs, so start jitter still yields the true period
      const d = Math.round((list[j].from - list[i].from) / (j - i));
      if (d >= 2) candidates.add(d);
    }
  }
  let best = null;
  for (const period of candidates) {
    const phases = new Set();
    for (const e of list) {
      const ph = e.from % period;
      if (phases.has(ph)) continue;
      phases.add(ph);
      const f = fit(period, e.from);
      if (f.hits < PERIODIC_MIN_WINDOWS) continue;
      if (!best || f.score > best.score || (f.score === best.score && period < best.period)) best = f;
    }
  }
  if (!best) return null;
  // refine the period over the members' own span so start jitter does not drift the phase
  const first = best.members[0].from;
  const last = best.members[best.members.length - 1].from;
  const span = Math.round((last - first) / best.period);
  const refined = span >= 1 ? fit((last - first) / span, best.members[best.members.length >> 1].from) : best;
  const s = refined.score >= best.score ? refined : best;
  const tol = PERIODIC_PHASE_TOLERANCE * s.period;
  const phase = s.members[s.members.length >> 1].from;
  let rangeSlots = 0;
  for (let k = phase - Math.floor((phase - startKey + tol) / s.period) * s.period; k <= endKey + tol; k += s.period) rangeSlots += 1;
  const ownSlots = Math.round((s.members[s.members.length - 1].from - s.members[0].from) / s.period) + 1;
  // episodes this dense hit a slot by chance this often; a schedule must beat that by PERIODIC_CHANCE_MARGIN
  const chance = (from, to) => {
    const n = list.filter((e) => e.from >= from - tol && e.from <= to + tol).length;
    return 1 - Math.exp(-(n / Math.max(1, to - from + 2 * tol)) * 2 * tol);
  };
  const need = (from, to) => Math.max(PERIODIC_MIN_FILL, chance(from, to) + PERIODIC_CHANCE_MARGIN);
  const wholeRange = s.hits >= need(startKey, endKey) * rangeSlots;
  const ownSpan = s.hits >= PERIODIC_MIN_OWN_RUNS && s.hits >= need(s.members[0].from, s.members[s.members.length - 1].from) * ownSlots;
  return wholeRange || ownSpan ? { members: s.members, period: s.period } : null;
}

// A window is a burst only against enough observed quiet time: at least BURST_MIN_BASELINE_MS outside
// the windows, the windows no more than BURST_MAX_SHARE of observed time, and not part of a schedule.
// Schedules only annotate: an on-schedule window stays a burst when its peak is BURST_SPIKE_FACTOR times the
// schedule's usual peak, or when it holds BURST_SIG_MIN+ records of a signature seen in no other run of the schedule.
function vetWindows(scan, windows, sigs) {
  if (windows.length === 0) return windows;
  const b = scan.buckets;
  const allBuckets = windows.reduce((n, w) => n + w.to - w.from + 1, 0);
  const minBase = Math.max(2, Math.ceil(BURST_MIN_BASELINE_MS / b.ms));
  const seconds = (n) => Math.round((n * b.ms) / 1000);
  const eps = errorEpisodes(b.global);
  const episodeOf = (w) => eps.find((e) => e.from <= w.from && w.to <= e.to);
  const held = [...new Set(windows.map(episodeOf))];
  const startKey = Math.floor(scan.lineRange.start / b.ms);
  const endKey = Math.floor(scan.lineRange.end / b.ms);
  const schedules = [];
  let rest = held;
  for (let n = 0; n < MAX_SCHEDULES; n++) {
    const sch = findSchedule(rest, startKey, endKey);
    if (!sch) break;
    schedules.push(sch);
    rest = rest.filter((e) => !sch.members.includes(e));
  }
  if (schedules.length) {
    // a signature first seen in this run: absent from every earlier run (at least NEW_IN_RUN_PRIOR_RUNS of them)
    const newInRun = (e, sch) => {
      const earlier = sch.members.filter((o) => o.from < e.from);
      return earlier.length >= NEW_IN_RUN_PRIOR_RUNS && sigs.some((sig) => sumKeys(sig.buckets, e.from, e.to) >= BURST_SIG_MIN &&
        earlier.every((o) => sumKeys(sig.buckets, o.from, o.to) === 0));
    };
    const kept = windows.filter((w) => {
      const e = episodeOf(w);
      const i = schedules.findIndex((x) => x.members.includes(e));
      if (i < 0) return true;
      w.schedule = `P${i + 1}`;
      if (e.peak >= BURST_SPIKE_FACTOR * median(schedules[i].members.map((m) => m.peak))) w.reason = 'spike-in-schedule';
      else if (newInRun(e, schedules[i])) w.reason = 'new-in-schedule';
      return Boolean(w.reason);
    });
    scan.scheduleNotes = schedules.map((sch, i) => ({ type: 'periodic-activity', schedule: `P${i + 1}`, windows: sch.members.length, period_seconds: seconds(sch.period) }));
    windows = kept;
  } else if (held.length === 2) {
    // two runs of the same size a day apart: probably a daily job seen twice, too few to call it a schedule
    const [x, y] = held;
    const ratio = (p, q) => Math.max(p, q) / Math.max(1, Math.min(p, q));
    if ((y.from - x.from) * b.ms >= PAIR_MIN_GAP_MS && ratio(x.records, y.records) <= PAIR_SIZE_RATIO && ratio(x.to - x.from + 1, y.to - y.from + 1) <= PAIR_DURATION_RATIO) {
      scan.scheduleNotes = [{ type: 'periodic-activity', schedule: 'P1', windows: 2, period_seconds: seconds(y.from - x.from) }];
      return [];
    }
  }
  if (windows.length === 0) return [];
  const winBuckets = windows.reduce((n, w) => n + w.to - w.from + 1, 0);
  const baseline = scan.covered - allBuckets;
  if (baseline < minBase) {
    scan.burstSuppressed = {
      type: 'insufficient-baseline', candidate_windows: windows.length, range_seconds: Math.round((scan.lineRange.end - scan.lineRange.start) / 1000),
      observed_seconds: seconds(scan.covered), bucket_seconds: seconds(1), baseline_seconds: seconds(Math.max(0, baseline)), min_baseline_seconds: seconds(minBase),
    };
    return [];
  }
  if (winBuckets > BURST_MAX_SHARE * scan.covered) {
    scan.burstSuppressed = { type: 'long-error-period', windows: windows.length, window_seconds: seconds(winBuckets), observed_seconds: seconds(scan.covered) };
    return [];
  }
  return windows;
}

// Windows where the error-record rate stands out from the typical non-empty bucket.
function detectBursts(scan, sigs) {
  const b = scan.buckets;
  const keys = [...b.global.keys()].sort((x, y) => x - y);
  const { start, end } = scan.lineRange;
  const total = Math.max(scan.covered, keys.length);
  const thr = Math.max(BURST_MIN_COUNT, BURST_FACTOR * medianWithZeros([...b.global.values()].map((g) => g.n), total));
  const windows = [];
  for (const k of keys) {
    if (b.global.get(k).n < thr) continue;
    const last = windows[windows.length - 1];
    if (last && k - last.to <= BURST_GAP_BUCKETS) last.to = k;
    else windows.push({ from: k, to: k });
  }
  const kept = vetWindows(scan, windows, sigs)
    .map((w) => {
      let records = 0;
      for (let k = w.from; k <= w.to; k++) records += b.global.get(k)?.n ?? 0;
      return { ...w, records, start: b.global.get(w.from).min, end: b.global.get(w.to).max };
    })
    .sort((x, y) => y.records - x.records)
    .slice(0, MAX_BURSTS)
    .sort((x, y) => x.start - y.start);
  const floorKey = Math.floor(scan.lineRange.start / b.ms);
  kept.forEach((w, i) => {
    w.id = `B${i + 1}`;
    w.priorFrom = Math.max(floorKey, w.from - (w.to - w.from + 1));
    w.priorTo = w.from - 1;
    w.perSig = [];
    for (const sig of sigs) {
      const during = sumKeys(sig.buckets, w.from, w.to);
      const before = w.priorTo >= w.priorFrom ? sumKeys(sig.buckets, w.priorFrom, w.priorTo) : 0;
      if (during || before) w.perSig.push({ sig, during, before });
      if (during >= BURST_SIG_MIN && during * 2 >= sig.count - sig.no_timestamp_count) sig.in_burst = true;
    }
  });
  return kept;
}

function classify(sig, ctx) {
  const hostsHit = sig.hosts.size;
  sig.hosts_hit = hostsHit;
  sig.reasons = [];
  if (!ctx.valid || sig.first_seen_ms === null) {
    sig.class = 'unclassified';
    return;
  }
  const st = seriesStats(sig, ctx);
  sig.peak = st.peak;
  const span = (sig.last_seen_ms - sig.first_seen_ms) / ctx.range;
  if (span >= BASELINE_SPAN && st.q.filter((n) => n > 0).length >= 3 && st.timed >= BASELINE_MIN_COUNT) {
    sig.class = 'baseline';
    return;
  }
  const r = sig.reasons;
  if ((sig.first_seen_ms - ctx.start) / ctx.range >= NEW_AFTER) r.push('new');
  if (st.peak >= Math.max(SPIKE_MIN, SPIKE_FACTOR * st.medianAll)) r.push('spike');
  if (st.th[0] >= 1 && st.th[2] >= ESCALATE_FACTOR * st.th[0]) r.push('escalating');
  if (hostsHit >= Math.max(BLAST_MIN_HOSTS, Math.ceil(BLAST_SHARE * ctx.totalHosts)) && span < BASELINE_SPAN) r.push('blast-radius');
  if (SEVERITY[sig.level] <= SEVERITY.ERROR && span < SEVERE_SHORT_SPAN) r.push('severe-short');
  if (sig.in_burst) r.push('burst');
  sig.class = r.length ? 'anomaly' : 'intermittent';
}

function rarityOf(sig) {
  return sig.new_since_baseline ? RARITY['new-since-baseline'] : RARITY[sig.class];
}

function compareRank(a, b) {
  return (
    SEVERITY[a.level] - SEVERITY[b.level] ||
    Number(a.passing_only) - Number(b.passing_only) ||
    b.hosts_hit - a.hosts_hit ||
    rarityOf(a) - rarityOf(b) ||
    a.count - b.count ||
    (a.first_seen_ms ?? Infinity) - (b.first_seen_ms ?? Infinity) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

function classLabel(sig) {
  if (sig.new_since_baseline) return 'new since the baseline run';
  if (sig.class === 'unclassified') return sig.first_seen_ms == null ? 'no timestamp' : 'log time range too short to classify';
  if (sig.class === 'anomaly') return `anomaly (${sig.reasons.map((r) => (r === 'new' ? 'first seen late in the log' : r)).join(', ')})`;
  return sig.class === 'baseline' ? 'baseline noise' : 'intermittent';
}

function range(scan) {
  return scan.lineRange.end - scan.lineRange.start;
}

function rankReason(sig, totalHosts) {
  const hosts = totalHosts === 0 ? 'no host data' : `${sig.hosts_hit} host${sig.hosts_hit === 1 ? '' : 's'} hit`;
  const at = isoOf(sig.first_seen_ms);
  const first = at === null ? 'first seen unknown' : `first seen ${at}`;
  const passing = sig.passing_only ? ['from passing test logs only (ranked lower)'] : [];
  return [`severity ${sig.level}`, hosts, classLabel(sig), ...passing, `count ${sig.count}`, first].join('; ');
}

// How many distinct ids the signature's records carry inside the windows where it is unusual: the bursts it sits in,
// else its own first-to-last span. Ids are run-local numbers from the parser; no id value reaches the output.
function affectedIds(sig, bursts, knownIds) {
  if (sig.idRecs.length === 0) return null;
  const unusual = sig.class === 'anomaly' || sig.new_since_baseline;
  if (!unusual) return { skipped: sig.class === 'unclassified' ? 'no time range' : sig.class };
  const windows = sig.in_burst ? bursts.map((w) => [w.start, w.end]) : [[sig.first_seen_ms, sig.last_seen_ms]];
  const seen = new Set();
  for (const [ts, ids] of sig.idRecs) {
    if (!windows.some(([a, b]) => ts >= a && ts <= b)) continue;
    for (const id of ids) seen.add(id);
  }
  const iso = isoOf;
  const total = seen.size;
  return {
    windows: windows.map(([a, b]) => ({ start: iso(a), end: iso(b) })),
    total,
    capped: sig.idRecsDropped > 0,
    implausible: knownIds > 0 && total / knownIds > IDS_IMPLAUSIBLE_SHARE,
  };
}

// Classifies, ranks and numbers the signatures (S001 = rank 1). Returns them sorted.
function analyzeSignatures(sigs, scan) {
  const { start, end } = scan.lineRange;
  const ctx = {
    ms: scan.buckets.ms,
    start,
    end,
    range: end - start,
    totalHosts: scan.hostStats.size,
    valid: start !== null && end - start >= MIN_RANGE_BUCKETS * scan.buckets.ms,
  };
  const covered = coveredBuckets([...scan.buckets.lines.keys()].sort((x, y) => x - y), scan.buckets.ms);
  ctx.covered = covered;
  scan.covered = covered;
  const totalBuckets = start === null ? 0 : Math.floor(range(scan) / scan.buckets.ms) + 1;
  const sparse = covered > 0 && totalBuckets > SPARSE_RANGE_FACTOR * covered && totalBuckets - covered >= SPARSE_MIN_EXTRA_BUCKETS
    ? { range_seconds: Math.round((end - start) / 1000), covered_seconds: Math.round((covered * scan.buckets.ms) / 1000) }
    : null;
  // A pattern seen only in logs with a 0-failure test summary ranks last within its severity, never below a lower one.
  const passingLogs = new Set(scan.logs.filter((l) => l.test_fail === 0).map((l) => l.label));
  for (const s of sigs) s.passing_only = s.logs.length > 0 && s.logs.every((l) => passingLogs.has(l));
  if (scan.baseline) for (const s of sigs) s.new_since_baseline = !scan.baseline.sigs.has(s.hash);
  const windows = ctx.valid ? detectBursts(scan, sigs) : [];
  for (const s of sigs) classify(s, ctx);
  sigs.sort(compareRank);
  sigs.forEach((s, i) => {
    s.rank = i + 1;
    s.id = `S${String(i + 1).padStart(3, '0')}`;
    s.rank_reason = rankReason(s, ctx.totalHosts);
  });
  for (const s of sigs) s.affected_ids = affectedIds(s, windows, scan.idIndex.size);
  const iso = isoOf;
  const bursts = windows.map((w) => {
    const list = (pick) => w.perSig.filter(pick).sort((x, y) => y.during - x.during || y.before - x.before || x.sig.rank - y.sig.rank).slice(0, MAX_BURST_LIST);
    const ref = (x) => ({ id: x.sig.id, before: x.before, during: x.during });
    return {
      id: w.id,
      start: iso(w.start),
      end: iso(w.end),
      records: w.records,
      bucket_seconds: scan.buckets.ms / 1000,
      top_signatures: list((x) => x.during > 0).slice(0, 5).map((x) => ({ id: x.sig.id, count: x.during })),
      rose: list((x) => x.during >= BURST_SIG_MIN && x.during >= 3 * x.before).map(ref),
      fell_silent: list((x) => x.before >= BURST_SIG_MIN && x.during === 0).map(ref),
      prior_window: { start: iso(w.priorFrom * scan.buckets.ms), end: iso(Math.min(w.start, (w.priorTo + 1) * scan.buckets.ms)) },
      reason: w.reason ?? 'rate',
      schedule: w.schedule ?? null,
    };
  });
  return { ctx, bursts, sparse, suppressed: [...(scan.scheduleNotes ?? []), ...(scan.burstSuppressed ? [scan.burstSuppressed] : [])] };
}

// Hosts that logged a fair amount and then stopped well before the log ended.
function quietHosts(scan) {
  const { start, end } = scan.lineRange;
  if (start === null) return [];
  const gap = Math.max(QUIET_MIN_MS, QUIET_RANGE_SHARE * (end - start));
  // ties keep first-seen order (host names are random per run, so they cannot order anything)
  return [...scan.hostStats.entries()]
    .filter(([, h]) => h.lines >= QUIET_MIN_LINES && end - h.last >= gap)
    .sort((a, b) => b[1].lines - a[1].lines)
    .slice(0, MAX_QUIET_HOSTS)
    .map(([host, h]) => ({ host, last_seen: isoOf(h.last), lines: h.lines }));
}

// Compares first-seen times of ids that appear in more than one log file.
function clockOffsets(files) {
  const out = [];
  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) {
      const [small, big, flip] = files[i].ids.size <= files[j].ids.size ? [files[i], files[j], false] : [files[j], files[i], true];
      const deltas = [];
      for (const [id, t] of small.ids) {
        const u = big.ids.get(id);
        if (u !== undefined) deltas.push(flip ? t - u : u - t);
      }
      if (deltas.length < CLOCK_MIN_SHARED) continue;
      const off = median(deltas);
      if (Math.abs(off) < CLOCK_MIN_MS) continue;
      const hours = Math.round(Math.abs(off) / 3600000);
      const whole = hours >= 1 && Math.abs(Math.abs(off) - hours * 3600000) <= WHOLE_HOUR_TOLERANCE_MS;
      out.push({
        logs: [files[i].label, files[j].label],
        shared_ids: deltas.length,
        offset_seconds: Math.round(off / 1000),
        likely: whole ? 'time zone shift (whole hours)' : 'clock skew or pipeline delay',
      });
    }
  }
  return out;
}

export { removeFromBuckets, noteLineBucket, quietHosts, clockOffsets, SEVERITY, newBuckets, addToBuckets, analyzeSignatures, median, MAX_BUCKETS };
