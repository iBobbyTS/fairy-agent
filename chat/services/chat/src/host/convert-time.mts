import { defineTool } from '../../../../packages/runtime/tools.mjs';

export function convertTime(instant: string, timeZone: string) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(instant);
  const date = new Date(instant);
  if (!match || !Number.isFinite(date.getTime()) || !new Date(match[1]!).toISOString().startsWith(match[1]!)) {
    throw new Error('Use a real ISO 8601 timestamp with Z or an explicit numeric UTC offset.');
  }
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]{0,79}$/.test(timeZone) || (timeZone !== 'UTC' && !timeZone.includes('/'))) {
    throw new Error('Use an IANA location such as Europe/Paris, not a time zone abbreviation.');
  }
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  });
  const part = Object.fromEntries(format.formatToParts(date).map(p => [p.type, p.value]));
  return `${date.toISOString()} = ${part.year}-${part.month}-${part.day} ${part.hour}:${part.minute}:${part.second} ${part.timeZoneName} (${timeZone}, tzdb ${process.versions.tz})`;
}

export const convertTimeTool = defineTool({
  name: 'convert_time',
  description: 'Convert an instant to the local date, clock time and UTC offset at the destination on that date using IANA rules. Use for time zone conversions instead of assuming a seasonal offset. This does not verify the event itself.',
  parameters: {
    instant: { type: 'string', required: true, description: 'Event timestamp such as 2025-06-01T14:30:00+08:00 or 2025-06-01T06:30Z.' },
    time_zone: { type: 'string', required: true, description: 'Destination IANA location name or UTC.' },
  },
  output: {
    schema: { type: 'object', properties: { text: { type: 'string', required: true } }, additionalProperties: false },
    render: (_args, value) => [{ type: 'text', text: value.text }],
  },
  async execute({ instant, time_zone }) { return { text: convertTime(instant, time_zone) }; },
});
