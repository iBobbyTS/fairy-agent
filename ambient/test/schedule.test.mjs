import assert from 'node:assert/strict';
import test from 'node:test';
import { occurrences } from '../src/schedule.mjs';

const at = Date.parse;
const list = (options, after, count = 3) => occurrences(options, at(after), count).map(value => new Date(value).toISOString());
const edmonton = { startDate: '2026-12-02', time: '09:30', timeZone: 'America/Denver' };

test('a one-time occurrence is never replayed; a missing interval is one in every unit', () => {
  const start = '2026-12-02T16:30:00.000Z';
  const once = { ...edmonton, unit: 'once' };
  assert.deepEqual(list(once, '2026-12-01T00:00Z'), [start]);
  assert.deepEqual(list(once, start), []);
  for (const unit of ['minute', 'hour', 'day', 'week', 'month', 'year']) {
    const cadence = { ...edmonton, unit, weekdays: [3], day: 2, month: 12 };
    assert.deepEqual(list(cadence, start), list({ ...cadence, interval: 1 }, start));
    assert.throws(() => list({ ...cadence, interval: 0 }, start), /interval/);
  }
  for (const timeZone of ['', '+08:00', 'Not/AZone']) assert.throws(() => list({ ...once, timeZone }, start), /time zone/);
});

test('elapsed intervals and biweekly multiple weekdays keep their anchor', () => {
  assert.deepEqual(list({ ...edmonton, unit: 'minute', interval: 30 }, '2026-12-02T16:31Z'),
    ['2026-12-02T17:00:00.000Z', '2026-12-02T17:30:00.000Z', '2026-12-02T18:00:00.000Z']);
  assert.deepEqual(list({ ...edmonton, unit: 'week', interval: 2, weekdays: [2, 5] }, '2026-12-01T00:00Z'),
    ['2026-12-04T16:30:00.000Z', '2026-12-15T16:30:00.000Z', '2026-12-18T16:30:00.000Z']);
});

test('calendar dates skip invalid days and handle ordinal weekdays', () => {
  const month = { ...edmonton, startDate: '2026-01-01', time: '09:30', timeZone: 'UTC', unit: 'month', interval: 1 };
  assert.deepEqual(list({ ...month, monthMode: 'day', day: 31 }, '2026-01-01T00:00Z'),
    ['2026-01-31T09:30:00.000Z', '2026-03-31T09:30:00.000Z', '2026-05-31T09:30:00.000Z']);
  assert.deepEqual(list({ ...month, monthMode: 'last' }, '2026-01-01T00:00Z'),
    ['2026-01-31T09:30:00.000Z', '2026-02-28T09:30:00.000Z', '2026-03-31T09:30:00.000Z']);
  assert.deepEqual(list({ ...month, monthMode: 'weekday', weekday: 5, ordinal: -1 }, '2026-01-01T00:00Z'),
    ['2026-01-30T09:30:00.000Z', '2026-02-27T09:30:00.000Z', '2026-03-27T09:30:00.000Z']);
  assert.deepEqual(list({ ...month, unit: 'year', month: 2, day: 29 }, '2026-01-01T00:00Z'),
    ['2028-02-29T09:30:00.000Z', '2032-02-29T09:30:00.000Z', '2036-02-29T09:30:00.000Z']);
});

test('daily runs shift through a daylight gap and run once during a fold', () => {
  assert.deepEqual(list({ ...edmonton, startDate: '2026-03-07', time: '02:30', unit: 'day', interval: 1 }, '2026-03-07T00:00Z'),
    ['2026-03-07T09:30:00.000Z', '2026-03-08T09:30:00.000Z', '2026-03-09T08:30:00.000Z']);
  assert.deepEqual(list({ ...edmonton, startDate: '2026-10-31', time: '01:30', unit: 'day', interval: 1 }, '2026-10-31T00:00Z'),
    ['2026-10-31T07:30:00.000Z', '2026-11-01T07:30:00.000Z', '2026-11-02T08:30:00.000Z']);
});
