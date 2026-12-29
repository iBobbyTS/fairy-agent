import assert from 'node:assert/strict';
import test from 'node:test';
import { countTokens } from '../dist/host/dream-tokens.mjs';

test('DeepSeek V4 counts raw text without chat framing, like Memory', () => {
  assert.equal(countTokens(''), 0);
  assert.equal(countTokens('Hello, world!'), 4);
  assert.equal(countTokens('今天的天气真不错。'), 5);
  assert.equal(countTokens('def add(a, b):\n    return a + b\n'), 12);
  assert.equal(countTokens('🧑🏽‍💻 １２３4567'), 12);
  assert.equal(countTokens('e\u0301é'), 3);
  assert.equal(countTokens('<｜begin▁of▁sentence｜>你好<｜end▁of▁sentence｜>'), 3);
});
