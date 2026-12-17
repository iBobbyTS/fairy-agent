export type TimeValue = string | number | Date | null | undefined;

export interface TimeText {
  label: string;
  title: string;
  datetime: string;
}

function dateParts(date: Date, timeZone?: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
  }).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? '';
  return {year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute')};
}

// The one site-wide timestamp format: today HH:mm, this year MM-DD, older YYYY-MM-DD.
// Its title carries the complete localized date and time. Keep the clock and the
// calendar comparison in the same time zone when a surface names one.
export function timeText(value: TimeValue, locale: string, options: {now?: Date; timeZone?: string} = {}): TimeText | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  const now = options.now ?? new Date();
  const time = dateParts(date, options.timeZone);
  const current = dateParts(now, options.timeZone);
  const label = time.year === current.year
    ? time.month === current.month && time.day === current.day
      ? `${time.hour}:${time.minute}`
      : `${time.month}-${time.day}`
    : `${time.year}-${time.month}-${time.day}`;
  return {
    label,
    datetime: date.toISOString(),
    title: options.timeZone ? date.toLocaleString(locale, {timeZone: options.timeZone}) : date.toLocaleString(locale),
  };
}
