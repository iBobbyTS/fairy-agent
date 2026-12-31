const minute = 60_000;
const day = 86_400_000;
const units = new Set(['once', 'minute', 'hour', 'day', 'week', 'month', 'year']);

function integer(value, minimum, maximum, label) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) throw new Error('Invalid ' + label);
  return value;
}

function formatter(zone) {
  return new Intl.DateTimeFormat('en-CA-u-nu-latn', {
    timeZone: zone, calendar: 'gregory', hourCycle: 'h23', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
}

function wall(format, instant) {
  const parts = Object.fromEntries(format.formatToParts(instant).map(({type, value}) => [type, +value]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

function parseDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date) || date < '1900-01-01') throw new Error('Invalid start date');
  const start = Date.parse(date + 'T00:00:00.000Z');
  if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== date) throw new Error('Invalid start date');
  return start;
}

export function normalizeSchedule(input) {
  if (!input || !units.has(input.unit)) throw new Error('Invalid frequency');
  const {unit, startDate, time, timeZone} = input;
  const interval = integer(input.interval === undefined ? 1 : input.interval, 1, 100_000, 'interval');
  parseDate(startDate);
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Invalid time');
  if (typeof timeZone !== 'string' || !timeZone || /^[+-]/.test(timeZone) || timeZone.length > 100) throw new Error('Invalid time zone');
  try { formatter(timeZone); } catch { throw new Error('Invalid time zone'); }
  const result = {unit, interval, startDate, time, timeZone};
  if (unit === 'week') {
    if (!Array.isArray(input.weekdays) || input.weekdays.length < 1 || input.weekdays.length > 7) throw new Error('Choose at least one weekday');
    result.weekdays = [...new Set(input.weekdays.map(value => integer(value, 1, 7, 'weekday')))].sort((a, b) => a - b);
  }
  if (unit === 'month') {
    result.monthMode = input.monthMode ?? 'day';
    if (!['day', 'last', 'weekday'].includes(result.monthMode)) throw new Error('Invalid monthly date rule');
    if (result.monthMode === 'day') result.day = integer(input.day, 1, 31, 'day of month');
    if (result.monthMode === 'weekday') {
      result.weekday = integer(input.weekday, 1, 7, 'weekday');
      result.ordinal = input.ordinal === -1 ? -1 : integer(input.ordinal, 1, 5, 'weekday occurrence');
    }
  }
  if (unit === 'year') {
    result.month = integer(input.month, 1, 12, 'month');
    const max = new Date(Date.UTC(2000, result.month, 0)).getUTCDate();
    result.day = integer(input.day, 1, max, 'day of month');
  }
  return result;
}

// Use the earlier instant in a fall fold and advance by the size of a spring gap.
function resolveWall(format, local) {
  const offsets = new Set();
  for (const hint of [-2 * day, -day, 0, day, 2 * day]) {
    const probe = local + hint;
    offsets.add(wall(format, probe) - probe);
  }
  const possible = [...offsets].map(offset => local - offset);
  const matches = possible.filter(value => wall(format, value) === local);
  if (matches.length) return Math.min(...matches);
  return possible
    .map(value => [value, wall(format, value) - local])
    .filter(([, diff]) => diff > 0)
    .sort((a, b) => a[1] - b[1])[0]?.[0];
}

function weekday(date) {
  return (new Date(date).getUTCDay() + 6) % 7 + 1;
}

function months(date) {
  const value = new Date(date);
  return 12 * value.getUTCFullYear() + value.getUTCMonth();
}

function monthDate(year, month, schedule) {
  const first = Date.UTC(year, month, 1);
  const last = Date.UTC(year, month + 1, 0);
  let calendarDay = schedule.day;
  if (schedule.monthMode === 'last') return last;
  if (schedule.monthMode === 'weekday') {
    if (schedule.ordinal === -1) return last - ((weekday(last) - schedule.weekday + 7) % 7) * day;
    calendarDay = 1 + ((schedule.weekday - weekday(first) + 7) % 7) + 7 * (schedule.ordinal - 1);
  }
  const target = first + (calendarDay - 1) * day;
  return target <= last ? target : undefined;
}

export function occurrences(input, after, count = 1) {
  const schedule = normalizeSchedule(input);
  const {unit, interval} = schedule;
  const format = formatter(schedule.timeZone);
  const start = parseDate(schedule.startDate);
  const [hours, minutes] = schedule.time.split(':').map(Number);
  const at = (hours * 60 + minutes) * minute;
  if (unit === 'once') {
    const instant = resolveWall(format, start + at);
    return instant > after ? [instant] : [];
  }
  const localAfter = wall(format, after);
  if (unit === 'minute' || unit === 'hour') {
    const first = resolveWall(format, start + at);
    const step = interval * (unit === 'minute' ? minute : 60 * minute);
    const i = Math.max(0, Math.floor((after - first) / step) + 1);
    return Array.from({length: count}, (_, j) => first + (i + j) * step).filter(value => value <= Date.UTC(9999, 11, 31, 23, 59));
  }

  const monday = start - (weekday(start) - 1) * day;
  const startMonth = months(start);
  const years = new Date(start).getUTCFullYear();
  const index = unit === 'day' ? (localAfter - start) / day
    : unit === 'week' ? (localAfter - monday) / (7 * day)
      : unit === 'month' ? months(localAfter) - startMonth
        : new Date(localAfter).getUTCFullYear() - years;
  const results = [];
  // Gregorian dates repeat over 400 years, including invalid selected month days.
  const periodLimit = unit === 'month' ? 4_800 : unit === 'year' ? 400 : 100;
  const firstPeriod = Math.max(0, Math.floor(index / interval) - 1);
  for (let i = firstPeriod; i < firstPeriod + periodLimit && results.length < count; i++) {
    let candidates;
    if (unit === 'day') candidates = [start + i * interval * day];
    if (unit === 'week') candidates = schedule.weekdays.map(w => monday + (i * interval * 7 + w - 1) * day);
    if (unit === 'month') {
      const month = startMonth + i * interval;
      if (Math.floor(month / 12) > 9999) break;
      candidates = [monthDate(Math.floor(month / 12), month % 12, schedule)];
    }
    if (unit === 'year') {
      const year = years + i * interval;
      if (year > 9999) break;
      candidates = [monthDate(year, schedule.month - 1, schedule)];
    }
    for (const candidate of candidates) {
      if (candidate === undefined || candidate < start || candidate >= Date.UTC(10000, 0, 1)) continue;
      const instant = resolveWall(format, candidate + at);
      if (instant !== undefined && instant > after) results.push(instant);
      if (results.length === count) break;
    }
  }
  return results;
}
