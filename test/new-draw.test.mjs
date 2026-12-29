import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../app/lib/api.mjs';
import { createMemoryStore } from '../app/lib/store-memory.mjs';

// A clock that always moves forward, so no two steps share a millisecond.
async function drawnGroup(names) {
  let time = Date.parse('2026-12-01');
  const api = createApi(createMemoryStore(), { now: () => (time += 1000) });
  const call = async (method, path, token, body) => {
    const res = await api({
      method,
      path,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      query: {},
      rawBody: body ? JSON.stringify(body) : '',
    });
    assert.ok(res.status < 300, `${method} ${path}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const { groupId, joinCode, adminToken } = await call('POST', '/api/groups', null, {
    name: 'Hostel',
    organizerName: 'Asha',
    budget: 500,
    exchangeDate: '2026-12-25',
  });
  const people = {};
  const join = async (name) => {
    people[name] = await call('POST', `/api/groups/${groupId}/join`, null, { code: joinCode, name });
  };
  for (const name of names) await join(name);
  const draw = (body = {}) => call('POST', '/api/admin/draw', adminToken, body);
  await draw();
  return {
    join,
    draw,
    open: (name) => call('POST', '/api/me/opened', people[name].token),
    remove: (name) => call('POST', `/api/admin/people/${people[name].participantId}/remove`, adminToken, {}),
    // The page shows an envelope sealed unless it was opened and hasn't changed since.
    sealed: async (name) => {
      const { me, draw: mine } = await call('GET', '/api/me', people[name].token);
      return !me.opened || mine.updated;
    },
    opened: async () => {
      const admin = await call('GET', '/api/admin', adminToken);
      return admin.people.filter((p) => p.opened).map((p) => p.name);
    },
  };
}

test('names drawn again after a cancelled draw arrive in sealed envelopes', async () => {
  const group = await drawnGroup(['Asha', 'Kabir', 'Meera']);
  await group.open('Asha');
  await group.open('Kabir');

  assert.equal((await group.remove('Meera')).method, 'reset');
  assert.deepEqual(await group.opened(), []);
  await group.join('Zoya');
  await group.draw();

  for (const name of ['Asha', 'Kabir', 'Zoya']) assert.equal(await group.sealed(name), true, name);
  assert.deepEqual(await group.opened(), []);

  await group.open('Asha');
  assert.equal(await group.sealed('Asha'), false);
  assert.deepEqual(await group.opened(), ['Asha']);
});

test('a redraw starts the opened count again', async () => {
  const group = await drawnGroup(['Asha', 'Kabir', 'Meera', 'Zoya']);
  await group.open('Asha');
  await group.open('Kabir');
  assert.deepEqual(await group.opened(), ['Asha', 'Kabir']);

  await group.draw({ redraw: true });
  assert.equal(await group.sealed('Asha'), true);
  assert.deepEqual(await group.opened(), []);

  await group.open('Kabir');
  assert.deepEqual(await group.opened(), ['Kabir']);
});

test('the opened count does not show the organizer whose envelope a dropout changed', async () => {
  const names = ['Asha', 'Kabir', 'Meera', 'Rohan', 'Zoya'];
  const group = await drawnGroup(names);
  for (const name of names) await group.open(name);

  assert.equal((await group.remove('Zoya')).method, 'repaired');
  const left = names.slice(0, -1);
  const resealed = [];
  for (const name of left) if (await group.sealed(name)) resealed.push(name);
  assert.equal(resealed.length, 1, 'one Santa has a new name to open');
  assert.deepEqual(await group.opened(), left);
});
