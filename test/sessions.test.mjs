import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionStore } from '../src/sessions.mjs';

test('SessionStore supports 1-to-N tab ownership without losing prior tabs on new-tab', () => {
  const store = new SessionStore();
  const live = new Set(['t1', 't2', 't3']);
  const isAlive = (id) => live.has(id);

  store.bind('agent-a', 't1');
  store.bind('agent-a', 't2');
  store.bind('agent-a', 't3');

  assert.equal(store.size, 1);
  assert.equal(store.getActiveTab('agent-a', isAlive), 't3');
  assert.deepEqual(store.getOwnedTabs('agent-a', isAlive), ['t1', 't2', 't3']);

  // All 3 tabs remain owned so another agent cannot claim t1 or t2 as unbound
  assert.equal(store.isTabOwned('t1'), true);
  assert.equal(store.isTabOwned('t2'), true);
  assert.equal(store.isTabOwned('t3'), true);
  assert.deepEqual(store.ownersOfTab('t1'), ['agent-a']);
  assert.deepEqual(store.ownersOfTab('t2'), ['agent-a']);
  assert.deepEqual(store.ownersOfTab('t3'), ['agent-a']);

  // Closing the active tab promotes the most recent remaining owned tab
  live.delete('t3');
  store.onTabClosed('t3');
  assert.equal(store.getActiveTab('agent-a', isAlive), 't2');
  assert.deepEqual(store.getOwnedTabs('agent-a', isAlive), ['t1', 't2']);
  assert.equal(store.isTabOwned('t3'), false);

  // Closing a non-active tab keeps activeTab unchanged
  live.delete('t1');
  store.onTabClosed('t1');
  assert.equal(store.getActiveTab('agent-a', isAlive), 't2');
  assert.deepEqual(store.getOwnedTabs('agent-a', isAlive), ['t2']);

  // Closing the final owned tab removes the session cleanly
  live.delete('t2');
  store.onTabClosed('t2');
  assert.equal(store.getActiveTab('agent-a', isAlive), null);
  assert.deepEqual(store.getOwnedTabs('agent-a', isAlive), []);
  assert.equal(store.size, 0);
});

test('SessionStore claimOnly assigns popup ownership without clobbering activeTab', () => {
  const store = new SessionStore();
  const live = new Set(['t1', 't2', 't3']);
  const isAlive = (id) => live.has(id);

  // If session has no activeTab yet, claimOnly sets it
  store.claimOnly('agent-a', 't1');
  assert.equal(store.getActiveTab('agent-a', isAlive), 't1');

  // When activeTab is already set, claimOnly adds ownership without switching activeTab
  store.claimOnly('agent-a', 't2');
  assert.equal(store.getActiveTab('agent-a', isAlive), 't1');
  assert.deepEqual(store.getOwnedTabs('agent-a', isAlive), ['t1', 't2']);
  assert.equal(store.isTabOwned('t2'), true);
});

test('SessionStore prunes dead tabs lazily and supports shared ownership via select', () => {
  const store = new SessionStore();
  const live = new Set(['t1', 't2']);
  const isAlive = (id) => live.has(id);

  store.bind('agent-a', 't1');
  store.bind('agent-a', 't2');
  store.bind('agent-b', 't1');

  assert.equal(store.size, 2);
  assert.deepEqual(store.ownersOfTab('t1').sort(), ['agent-a', 'agent-b']);

  // Simulate t2 closing without explicit onTabClosed call (lazy prune)
  live.delete('t2');
  assert.equal(store.getActiveTab('agent-a', isAlive), 't1');
  assert.deepEqual(store.getOwnedTabs('agent-a', isAlive), ['t1']);
});
