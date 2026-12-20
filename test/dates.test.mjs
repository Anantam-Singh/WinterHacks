import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../app/lib/api.mjs';
import { createMemoryStore } from '../app/lib/store-memory.mjs';

const caller = (api) => (method, path, { token, body } = {}) =>
  api({
    method,
    path,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    query: {},
    rawBody: body ? JSON.stringify(body) : '',
  });

test('a swap day that is not on the calendar is refused', async () => {
  const call = caller(createApi(createMemoryStore(), { now: () => Date.parse('2027-01-10') }));
  const create = (exchangeDate) =>
    call('POST', '/api/groups', { body: { name: 'Hostel', organizerName: 'Asha', budget: 500, exchangeDate } });

  for (const bad of ['2027-02-29', '2027-02-31', '2027-04-31']) {
    const res = await create(bad);
    assert.equal(res.status, 400, bad);
    assert.match(res.body.error, /does not exist/);
  }
  assert.equal((await create('2027-02-28')).status, 201);
  assert.equal((await create('2028-02-29')).status, 201);
});
