import assert from 'node:assert/strict';
import test from 'node:test';
import { answerParts } from '../src/ui/openui.ts';

test('streams OpenUI as soon as the opening fence is complete', () => {
  assert.deepEqual(answerParts('Intro\n\n```open', true), [{ kind: 'markdown', text: 'Intro\n\n' }]);
  assert.deepEqual(answerParts('Intro\n\n```openui-v1\nroot = Col([', true), [
    { kind: 'markdown', text: 'Intro\n\n' },
    { kind: 'openui', text: 'root = Col([', streaming: true },
  ]);
});

test('replays the stored program inline among normal Markdown blocks', () => {
  const program = 'root = Col([Title("Plan")])\n';
  assert.deepEqual(answerParts('Intro\n\n```openui-v1\n' + program + '```\n\nSources', false), [
    { kind: 'markdown', text: 'Intro\n\n' },
    { kind: 'openui', text: program },
    { kind: 'markdown', text: '\nSources' },
  ]);
});

test('leaves code examples containing OpenUI fences as ordinary Markdown', () => {
  const example = '````markdown\n```openui-v1\nroot = Col([])\n```\n````';
  assert.deepEqual(answerParts(example, false), [{ kind: 'markdown', text: example }]);
});

test('replays a standalone unfenced OpenUI reply without sending dollar variables to Markdown', () => {
  const program = 'root = Col([status])\n$picked = 0\n$final = 0\nstatus = Text($picked == $final ? "Ready" : "Playing")\n';
  assert.deepEqual(answerParts(program, false), [{ kind: 'openui', text: program }]);
  for (const text of [program + '\nA note about the game.', '```text\n' + program + '```']) {
    assert.deepEqual(answerParts(text, false), [{ kind: 'markdown', text }]);
  }
});
