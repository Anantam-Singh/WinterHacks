import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 34567;

const get = (path) =>
  new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: PORT, path }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    })
      .on('error', reject)
      .end();
  });

test('an odd URL does not bring down the local server', async (t) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../local/server.mjs', import.meta.url))], {
    env: { ...process.env, PORT, TABLE_NAME: '', LOCAL_DB_FILE: join(tmpdir(), `santa-test-${process.pid}.json`) },
  });
  t.after(() => child.kill());
  await once(child.stdout, 'data');

  assert.equal(await get('//'), 404);
  assert.equal(await get('/'), 200);
});
