import test from 'node:test';
import assert from 'node:assert/strict';
import { commands, keyName } from '../js/core/commands.js';

test('commands run, hide behind when(), and can be removed', () => {
  let ran = 0, visible = false;
  const off = commands.add({ id: 'a', title: 'A', when: () => visible, run: () => ran++ });
  assert.equal(commands.run('a'), false);
  assert.equal(commands.all().length, 0);
  visible = true;
  assert.equal(commands.run('a'), true);
  assert.equal(ran, 1);
  off();
  assert.equal(commands.run('a'), false);
});

test('a second command cannot take a shortcut that is in use', () => {
  commands.add({ id: 'x', title: 'X', keys: 'Shift+R', run() {} });
  commands.add({ id: 'y', title: 'Y', keys: 'Shift+R', run() {} });
  assert.equal(commands.get('x').keys, 'Shift+R');
  assert.equal(commands.get('y').keys, undefined);
  commands.add({ id: 'x', title: 'X again', keys: 'Shift+R', run() {} }); // re-adding keeps its own
  assert.equal(commands.get('x').keys, 'Shift+R');
});

test('a failing command is reported, not thrown', () => {
  const error = console.error;
  let logged = 0;
  console.error = () => logged++;
  commands.add({ id: 'bad', title: 'Bad', run: () => { throw new Error('no'); } });
  assert.equal(commands.run('bad'), true);
  console.error = error;
  assert.equal(logged, 1);
});

test('key names', () => {
  const k = (o) => keyName({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, key: '', code: '', ...o });
  assert.equal(k({ code: 'KeyR', key: 'r' }), 'R');
  assert.equal(k({ code: 'KeyR', key: 'R', shiftKey: true }), 'Shift+R');
  assert.equal(k({ code: 'KeyR', key: 'r', ctrlKey: true }), null);
  assert.equal(k({ code: 'Slash', key: '?', shiftKey: true }), '?');
  assert.equal(k({ code: 'ShiftLeft', key: 'Shift', shiftKey: true }), null);
});
