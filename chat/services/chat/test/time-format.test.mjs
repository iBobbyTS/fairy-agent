import assert from 'node:assert/strict';
import { test } from 'node:test';
import { timeText } from '../../../packages/ui/time-format.ts';

const now = new Date('2026-12-15T05:00:00Z');
const zone = 'America/Edmonton';
const at = value => timeText(value, 'zh-CN', { now, timeZone: zone });

test('time text serves today, this year and older dates in one format', () => {
  assert.equal(at('2026-12-15T04:59:00Z')?.label, '22:59'); // Dec 14 in Edmonton
  assert.equal(at('2026-12-13T16:05:00Z')?.label, '12-13'); // yesterday is an ordinary date
  assert.equal(at('2026-02-03T11:05:00Z')?.label, '02-03');
  assert.equal(at('2025-02-03T11:05:00Z')?.label, '2025-02-03');
});

test('time text zero-pads the clock and keeps the complete localized title', () => {
  const today = at('2026-12-14T06:00:00Z');
  assert.equal(today?.label, '00:00');
  assert.equal(today?.datetime, '2026-12-14T06:00:00.000Z');
  assert.equal(today?.title, new Date('2026-12-14T06:00:00Z').toLocaleString('zh-CN', { timeZone: zone }));
  assert.equal(timeText('2026-02-03T11:05:00Z', 'en', { now, timeZone: zone })?.title,
    new Date('2026-02-03T11:05:00Z').toLocaleString('en', { timeZone: zone }));
});

test('time text compares the calendar in the named time zone', () => {
  // New year's midnight differs between the browser and a scheduled target's zone.
  const now = new Date('2026-01-01T05:00:00Z');
  const value = '2025-12-31T23:30:00Z';
  assert.equal(timeText(value, 'en', { now, timeZone: 'UTC' })?.label, '2025-12-31');
  assert.equal(timeText(value, 'en', { now, timeZone: 'Asia/Shanghai' })?.label, '07:30');
  assert.equal(timeText('2025-12-31T15:00:00Z', 'en', { now, timeZone: 'America/Edmonton' })?.label, '08:00');
  assert.equal(timeText('2025-12-31T15:00:00Z', 'en', { now, timeZone: 'UTC' })?.label, '2025-12-31');
});

test('time text accepts date objects and rejects missing or invalid values', () => {
  assert.equal(timeText(new Date('2026-12-15T05:00:00Z'), 'en', { now, timeZone: zone })?.label, '23:00');
  assert.equal(timeText(new Date('2026-12-15T05:00:00Z').getTime(), 'en', { now, timeZone: zone })?.label, '23:00');
  assert.equal(timeText(undefined, 'en', { now }), undefined);
  assert.equal(timeText(null, 'en', { now }), undefined);
  assert.equal(timeText('', 'en', { now }), undefined);
  assert.equal(timeText('not a date', 'en', { now }), undefined);
  assert.equal(timeText(new Date('invalid'), 'en', { now }), undefined);
});
