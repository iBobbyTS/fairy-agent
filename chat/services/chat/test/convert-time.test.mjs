import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convertTime } from '../dist/host/convert-time.mjs';

test('instant conversion handles local calendar rollover and changed offsets', () => {
  assert.match(convertTime('2027-01-27T11:00+08:00', 'America/Edmonton'), /2027-01-26 21:00:00 GMT-06:00/);
  assert.match(convertTime('2025-01-27T11:00+08:00', 'America/Edmonton'), /2025-01-26 20:00:00 GMT-07:00/);
  assert.match(convertTime('2025-12-31T18:15Z', 'Asia/Kathmandu'), /2026-01-01 00:00:00 GMT[+]05:45/);
});

test('refuses missing offsets, invalid dates and ambiguous zones', () => {
  for (const bad of ['2026-02-29T09:00Z', '2026-08-01T08:30', '2026-01-05T25:00Z']) assert.throws(() => convertTime(bad, 'UTC'));
  for (const zone of ['PST', 'UTC-07:00', 'Not/A_City']) assert.throws(() => convertTime('2026-08-01T08:30Z', zone));
});
