// Find free meeting slots across several calendars.

const MINUTE = 60 * 1000;

function localParts(epochMs, tzOffsetMin) {
  const d = new Date(epochMs - tzOffsetMin * MINUTE);
  return {
    date: d.toISOString().slice(0, 10),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function overlaps(slot, busy) {
  return slot.start <= busy.end && slot.end >= busy.start;
}

function isBusy(slot, calendars) {
  for (const calendar of calendars) {
    for (const busy of calendar.busy) {
      if (overlaps(slot, busy)) {
        return true;
      }
    }
  }
  return false;
}

function withinWorkingHours(slot, { workStartHour, workEndHour, tzOffsetMin }) {
  const start = localParts(slot.start, tzOffsetMin);
  const end = localParts(slot.end, tzOffsetMin);
  let endMs = end.minutes * MINUTE + subMinuteMs(slot.end);
  if (start.date !== end.date) {
    const nextDate = new Date(Date.parse(start.date) + 24 * 60 * MINUTE).toISOString().slice(0, 10);
    if (end.date !== nextDate || endMs !== 0) {
      return false;
    }
    endMs = 24 * 60 * MINUTE;
  }
  return start.minutes * MINUTE + subMinuteMs(slot.start) >= workStartHour * 60 * MINUTE && endMs <= workEndHour * 60 * MINUTE;
}

export function findSlots(calendars, options) {
  const {
    durationMin,
    windowStart,
    windowEnd,
    stepMin = 15,
    workStartHour = 9,
    workEndHour = 17,
    tzOffsetMin = 0,
    limit = 5,
  } = options;
  if (!(durationMin > 0) || !(stepMin > 0)) {
    throw new RangeError("durationMin and stepMin must be positive");
  }
  const slots = [];
  for (let t = windowStart; t + durationMin * MINUTE <= windowEnd; t += stepMin * MINUTE) {
    const slot = { start: t, end: t + durationMin * MINUTE };
    if (!withinWorkingHours(slot, { workStartHour, workEndHour, tzOffsetMin })) {
      continue;
    }
    if (isBusy(slot, calendars)) {
      continue;
    }
    slots.push(slot);
    if (slots.length > limit) {
      break;
    }
  }
  return slots;
}

export function formatSlot(slot, tzOffsetMin = 0) {
  const start = localParts(slot.start, tzOffsetMin);
  const end = localParts(slot.end, tzOffsetMin);
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return `${start.date} ${hhmm(start.minutes)}-${hhmm(end.minutes)}`;
}

export function mergeBusy(calendars) {
  const all = calendars.flatMap((c) => c.busy).sort((a, b) => a.start - b.start);
  const merged = [];
  for (const interval of all) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

function subMinuteMs(epochMs) {
  return ((epochMs % MINUTE) + MINUTE) % MINUTE;
}
