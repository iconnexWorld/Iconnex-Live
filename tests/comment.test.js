import assert from 'node:assert/strict';
import test from 'node:test';
import { Live } from '../server/live.js';

const live = () => Object.assign(Object.create(Live.prototype), {
  store: { show: {} }, state: { comment: null, recentComments: [] }, hub: { changed() {} }
});

test('a viewer comment goes on screen tidied, is remembered once, and hides with empty text', async () => {
  const l = live();
  await l.action({ type: 'comment', name: '  Somchai ', text: 'ส่งออกไป\n  ญี่ปุ่น  เริ่มยังไง' });
  assert.equal(l.state.comment.name, 'Somchai');
  assert.equal(l.state.comment.text, 'ส่งออกไป ญี่ปุ่น เริ่มยังไง');
  await l.action({ type: 'comment', name: 'A', text: 'two' });
  await l.action({ type: 'comment', name: 'Somchai', text: 'ส่งออกไป ญี่ปุ่น เริ่มยังไง' });
  assert.deepEqual(l.state.recentComments.map((c) => c.text), ['ส่งออกไป ญี่ปุ่น เริ่มยังไง', 'two']);
  await l.action({ type: 'comment', text: '' });
  assert.equal(l.state.comment, null);
});

test('comments that are too long or not text are refused and the screen stays as it was', async () => {
  const l = live();
  await assert.rejects(l.action({ type: 'comment', text: 'x'.repeat(281) }), /280/);
  await assert.rejects(l.action({ type: 'comment', text: '   ' }), /280/);
  await assert.rejects(l.action({ type: 'comment', text: { a: 1 } }), /ไม่ถูกต้อง/);
  assert.equal(l.state.comment, null);
});
