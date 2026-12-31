import {test} from 'node:test';
import assert from 'node:assert/strict';
import {describeSchedule, formTarget, runStatus, scheduleInput, taskKey, taskTarget} from '../packages/ui/schedule.ts';

const base = {startDate: '2028-02-29', time: '08:30', timeZone: 'America/Edmonton', interval: 2};

test('the calendar serializes only fields used by the chosen unit', () => {
  const draft = {...base, monthMode: 'weekday', ordinal: -1, weekday: 7, month: 2, day: 29, weekdays: [1, 7]};
  assert.deepEqual(scheduleInput({...draft, unit: 'once'}), {...base, unit: 'once', interval: 1});
  for (const unit of ['minute', 'hour', 'day']) assert.deepEqual(scheduleInput({...draft, unit}), {...base, unit});
  assert.deepEqual(scheduleInput({...draft, unit: 'week'}), {...base, unit: 'week', weekdays: [1, 7]});
  assert.deepEqual(scheduleInput({...draft, unit: 'month'}), {...base, unit: 'month', monthMode: 'weekday', ordinal: -1, weekday: 7});
  assert.deepEqual(scheduleInput({...draft, unit: 'month', monthMode: 'last'}), {...base, unit: 'month', monthMode: 'last'});
  assert.deepEqual(scheduleInput({...draft, unit: 'month', monthMode: 'day'}), {...base, unit: 'month', monthMode: 'day', day: 29});
  assert.deepEqual(scheduleInput({...draft, unit: 'year'}), {...base, unit: 'year', month: 2, day: 29});
});

test('cards describe old and current calendars in English and Chinese, including ISO Sunday', () => {
  assert.equal(describeSchedule('en', {...base, unit: 'once'}), 'Once · 2028-02-29 · 08:30 · America/Edmonton');
  assert.match(describeSchedule('zh-CN', {...base, unit: 'month', monthMode: 'weekday', weekday: 7, ordinal: -1}), /最后一个星期日/);
  assert.match(describeSchedule('en', {...base, unit: 'year', month: 2, day: 29}), /February 29/);
  const old = {frequency: 'weekly', weekdays: [0], time: '10:30', timeZone: 'UTC'};
  assert.equal(describeSchedule('en', old), 'Every week · Sunday · 10:30 · UTC');
  assert.equal(runStatus('zh-CN', 'delivered'), '已送达');
  assert.equal(runStatus('en', 'interrupted'), 'Interrupted');
});

test('task ownership stays separate from the destination, including colliding IDs', () => {
  assert.equal(taskKey({owner: 'chat', id: 'a/b'}), 'chat/a%2Fb');
  assert.equal(taskKey({owner: 'ambient', id: 'a/b'}), 'ambient/a%2Fb');
  assert.deepEqual(taskTarget({module: 'ambient'}, 'home'), {kind: 'ambient', assistant_id: 'home'});
  assert.deepEqual(taskTarget(formTarget({kind: 'ambient', assistantId: 'other'}), 'home'), {kind: 'ambient', assistant_id: 'other'});
  assert.deepEqual(taskTarget(formTarget({kind: 'thread', threadId: 't1'})), {kind: 'thread', thread_id: 't1'});
  assert.deepEqual(taskTarget(formTarget({kind: 'new_chat', organization: 'project', title: 'Digest', collectionId: 'p1'})),
    {kind: 'new_chat', organization: 'project', title: 'Digest', collection_id: 'p1'});
});

test('Portal forwards schedules through both APIs and rejects extra Ambient operations', async () => {
  const {createPortalUpstreams, portalApi} = await import('../services/gateway/src/portal-upstreams.ts');
  const origin = 'https://portal.example.test';
  const binding = {fetch: async (url, init) => Response.json({method: init.method, path: url.pathname})};
  const upstreams = createPortalUpstreams({APP_HOST: 'portal.example.test', NAS_AMBIENT: binding, NAS_CHAT: binding,
    FAIRY_INTEROP_TOKEN: 'fixture'}, new URL(origin), false);
  const send = (path, method, headers = {origin}) => {
    const url = new URL(path, origin);
    return portalApi(new Request(url, {method, headers}), url, upstreams);
  };
  for (const prefix of ['/api/chat/tasks', '/api/ambient/schedules']) {
    for (const [method, suffix] of [['GET', '/all'], ['POST', '/preview'], ['POST', '/chat'], ['POST', '/ambient'],
      ['GET', '/chat/one'], ['PATCH', '/ambient/weekly-1'], ['DELETE', '/chat/one']]) {
      const path = prefix + suffix;
      assert.deepEqual(await (await send(path, method)).json(), {method, path});
    }
  }
  assert.equal((await send('/api/ambient/schedules/all', 'POST')).status, 405);
  assert.equal((await send('/api/ambient/schedules/chat/one/run', 'POST')).status, 404);
  assert.equal((await send('/api/ambient/schedules/chat/one', 'PATCH', {})).status, 403);
});
