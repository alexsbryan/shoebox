// SPDX-License-Identifier: AGPL-3.0-or-later
// A friend's space: its three rules, one test each, each watched failing with its rule planted out, and restic's
// protocol as the space speaks it.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Restic } from '../restic.mjs';
import { serveSpace } from '../space.mjs';
import { lend, space } from './helpers.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const lent = { 'x-svrngs-key': 'a'.repeat(64), 'x-svrngs-person': 'Ann' };
const ask = (at, path, { method = 'GET', body, headers = {} } = {}) =>
  fetch(`${at}${path}`, { method, body, headers: { ...lent, ...headers } });
const post = (at, path, body) => ask(at, path, { method: 'POST', body });

// A backup made through the lend, holding one file of each kind restic writes.
async function made(at) {
  const id = randomBytes(16).toString('hex');
  assert.equal((await post(at, `${id}/?create=true`)).status, 200);
  const files = { config: Buffer.from('the config restic writes once') };
  assert.equal((await post(at, `${id}/config`, files.config)).status, 200);
  for (const kind of ['data', 'keys', 'index', 'snapshots', 'locks']) {
    const bytes = randomBytes(kind === 'data' ? 300_000 : 500);
    files[`${kind}/${sha(bytes)}`] = bytes;
    assert.equal((await post(at, `${id}/${kind}/${sha(bytes)}`, bytes)).status, 200, kind);
  }
  return { id, files };
}

const onDisk = (root, id, path) => {
  const [kind, name] = path.split('/');
  return join(root, id, kind, ...(kind === 'data' ? [name.slice(0, 2)] : []), ...(name ? [name] : []));
};
const exists = (file) => readFile(file).then(
  () => true,
  () => false,
);

async function until(check, what, ms = 3000) {
  for (const start = Date.now(); Date.now() - start < ms; await sleep(25)) if (await check()) return;
  assert.fail(`waited ${ms} ms for ${what}`);
}

test('rule 1: only the code opens a backup: the space lists none, short names are refused, a wrong one is a 404', async (t) => {
  const { at, root } = await space(t);
  const { id, files } = await made(at);
  const pack = Object.keys(files).find((path) => path.startsWith('data/'));
  // Through the lend, the space itself answers nothing; the host sees counts, never names.
  const asked = await ask(at, '');
  assert.equal(asked.status, 404);
  assert.ok(!(await asked.text()).includes(id));
  const host = await fetch(at);
  assert.equal(host.status, 200);
  const page = await host.text();
  assert.match(page, /1 backup, /);
  assert.ok(!page.includes(id));
  // A page on another name that resolves here (DNS rebinding) is not the host: it reads nothing.
  const rebound = await new Promise((done, fail) => {
    const url = new URL(at);
    request({ host: url.hostname, port: url.port, path: '/', headers: { host: `evil.example:${url.port}` } }, done)
      .on('error', fail)
      .end();
  });
  rebound.resume();
  assert.equal(rebound.statusCode, 404);
  // A wrong name, a short one, or a path restic doesn't make: a 404 like any other, and nothing is made.
  const wrong = randomBytes(16).toString('hex');
  const name = pack.slice(5);
  for (const [method, path] of [
    ['GET', `${wrong}/config`],
    ['HEAD', `${wrong}/config`],
    ['GET', `${wrong}/keys/`],
    ['GET', `${wrong}/data/`],
    ['GET', `${wrong}/${pack}`],
    ['POST', `${wrong}/data/${sha('x')}`],
    ['POST', `${wrong}/config`],
    ['DELETE', `${wrong}/locks/${name}`],
    ['POST', `${id.slice(0, 31)}/?create=true`],
    ['POST', 'abc/?create=true'],
    ['GET', `${id}/other/`],
    ['GET', `${id}/data/${name.toUpperCase()}`],
    ['GET', `${id}/data/${name.slice(0, 2)}/${name}`],
    ['GET', `${id}/config/x`],
    ['GET', `${id}`],
    ['GET', '.incoming/'],
  ]) {
    const res = await ask(at, path, { method, ...(method === 'POST' ? { body: 'x' } : {}) });
    assert.equal(res.status, 404, `${method} /${path}`);
  }
  assert.deepEqual((await readdir(root)).sort(), ['.incoming', id].sort());
});

test('rule 2: nothing kept is deleted or replaced through the lend, except locks; a file must be named by its hash', async (t) => {
  const { at, root } = await space(t);
  const { id, files } = await made(at);
  for (const [path, bytes] of Object.entries(files)) {
    const res = await ask(at, `${id}/${path}`, { method: 'DELETE' });
    if (path.startsWith('locks/')) {
      assert.equal(res.status, 200, path);
      assert.equal(await exists(onDisk(root, id, path)), false, path);
    } else {
      assert.equal(res.status, 403, path);
      assert.deepEqual(await readFile(onDisk(root, id, path)), bytes, path);
    }
  }
  // Other bytes under a kept name, or a new name that isn't the bytes' hash: refused, nothing written.
  for (const path of Object.keys(files).filter((p) => p !== 'config' && !p.startsWith('locks/'))) {
    assert.equal((await post(at, `${id}/${path}`, randomBytes(500))).status, 400, path);
    assert.deepEqual(await readFile(onDisk(root, id, path)), files[path], path);
  }
  const stray = sha('not these bytes');
  assert.equal((await post(at, `${id}/snapshots/${stray}`, randomBytes(64))).status, 400);
  assert.equal(await exists(onDisk(root, id, `snapshots/${stray}`)), false);
  assert.equal((await post(at, `${id}/config`, Buffer.from('another config'))).status, 403);
  assert.deepEqual(await readFile(onDisk(root, id, 'config')), files.config);
});

test('rule 3: only whole files are kept: a cut upload leaves nothing, and restic’s retry then succeeds', async (t) => {
  const { at, root, base } = await space(t);
  const { id } = await made(at);
  const bytes = randomBytes(2 * 1024 ** 2);
  const name = sha(bytes);
  const file = onDisk(root, id, `data/${name}`);
  // Half the body, then the connection drops.
  const out = request(`${at}${id}/data/${name}`, {
    method: 'POST',
    headers: { ...lent, 'content-length': bytes.length },
  });
  out.on('error', () => {});
  t.after(() => out.destroy());
  out.write(bytes.subarray(0, bytes.length / 2));
  const begun = async () => (await readdir(join(root, '.incoming'))).length === 1 || (await exists(file));
  await until(begun, 'the upload to begin');
  out.destroy();
  await until(async () => (await readdir(join(root, '.incoming'))).length === 0, 'the cut upload to be dropped');
  assert.equal(await exists(file), false);
  assert.ok(!(await (await ask(at, `${id}/data/`)).json()).includes(name));
  assert.equal((await post(at, `${id}/data/${name}`, bytes)).status, 200);
  assert.deepEqual(await readFile(file), bytes);

  // Real restic through a lend that cuts its first pack upload partway: restic sends it again, and all is whole.
  let sends = 0;
  const big = (req) => req.method === 'POST' && req.url.includes('/data/') && req.headers['content-length'] > 1e6;
  const through = await lend(t, at, { cut: (req) => (big(req) && sends++ === 0 ? 100_000 : undefined) });
  const folder = join(base, 'files');
  await mkdir(folder);
  await writeFile(join(folder, 'big.bin'), randomBytes(5 * 1024 ** 2));
  const restic = new Restic(base, 'restic', { repo: `rest:${through}${randomBytes(16).toString('hex')}/`, secret: 'x' });
  await restic.init();
  await restic.run('backup', [], [folder]);
  assert.equal(sends, 2, 'the big pack was cut once, then sent again whole');
  assert.match(await restic.run('check', ['--read-data']), /no errors were found/);
  assert.deepEqual(await readdir(join(root, '.incoming')), []);
});

test('restic’s protocol: identical bytes again answer 200, Range reads, and v1 and v2 listings', async (t) => {
  const { at } = await space(t);
  const { id, files } = await made(at);
  const pack = Object.keys(files).find((path) => path.startsWith('data/'));
  const bytes = files[pack];
  // restic sends a file again when an answer was lost.
  assert.equal((await post(at, `${id}/${pack}`, bytes)).status, 200);
  assert.equal((await post(at, `${id}/config`, files.config)).status, 200);
  for (const [range, start, end] of [
    ['bytes=10-19', 10, 19],
    ['bytes=299990-', 299_990, 299_999],
    ['bytes=-7', 299_993, 299_999],
    ['bytes=0-999999', 0, 299_999],
  ]) {
    const res = await ask(at, `${id}/${pack}`, { headers: { range } });
    assert.equal(res.status, 206, range);
    assert.equal(res.headers.get('content-range'), `bytes ${start}-${end}/300000`);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(start, end + 1), range);
  }
  assert.equal((await ask(at, `${id}/${pack}`, { headers: { range: 'bytes=300000-' } })).status, 416);
  const whole = await ask(at, `${id}/${pack}`);
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), bytes);
  const head = await ask(at, `${id}/config`, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), String(files.config.length));
  const v2 = await ask(at, `${id}/data/`, { headers: { accept: 'application/vnd.x.restic.rest.v2' } });
  assert.equal(v2.headers.get('content-type'), 'application/vnd.x.restic.rest.v2');
  assert.deepEqual(await v2.json(), [{ name: pack.slice(5), size: 300_000 }]);
  const v1 = await ask(at, `${id}/keys/`);
  assert.deepEqual(await v1.json(), [Object.keys(files).find((p) => p.startsWith('keys/')).slice(5)]);
});

// A body sent in chunks, with no Content-Length: the space learns its size only as it reads.
const chunked = (url, bytes) =>
  new Promise((done, fail) => {
    const out = request(url, { method: 'POST', headers: lent }, (res) => done(res.resume().statusCode));
    out.on('error', fail);
    out.write(bytes.subarray(0, 300_000));
    out.end(bytes.subarray(300_000));
  });

// svrngs, sending a body on, takes an answer before the body's end as a cut connection, and tells restic 502.
test('a full space answers its 507 once the body is in, never partway through it', async (t) => {
  const { at } = await space(t, { size: 1_000_000 });
  const id = randomBytes(16).toString('hex');
  assert.equal((await post(at, `${id}/?create=true`)).status, 200);
  const over = randomBytes(2_000_000);
  let answered = null;
  const out = request(`${at}${id}/data/${sha(over)}`, {
    method: 'POST',
    headers: { ...lent, 'content-length': over.length },
  });
  const status = new Promise((done, fail) => {
    out.on('response', (res) => done((answered = res.resume().statusCode)));
    out.on('error', fail);
  });
  out.write(over.subarray(0, 500_000));
  await sleep(300);
  assert.equal(answered, null, 'no answer while the body is still coming');
  out.end(over.subarray(500_000));
  assert.equal(await status, 507);
});

test('the size limit: past it is a 507 that keeps nothing; a file counts once; the total holds across a restart', async (t) => {
  const size = 1_000_000;
  const { at, root, server } = await space(t, { size });
  const id = randomBytes(16).toString('hex');
  const room = async (to) => Number((await ask(to, `${id}/config`)).headers.get('x-shoebox-room'));
  assert.equal((await post(at, `${id}/?create=true`)).status, 200);
  const first = randomBytes(600_000);
  assert.equal((await post(at, `${id}/data/${sha(first)}`, first)).status, 200);
  assert.equal((await post(at, `${id}/data/${sha(first)}`, first)).status, 200);
  assert.equal(await room(at), 400_000, 'sent twice, counted once');
  const lock = randomBytes(100);
  assert.equal((await post(at, `${id}/locks/${sha(lock)}`, lock)).status, 200);
  assert.equal(await room(at), 399_900);
  assert.equal((await ask(at, `${id}/locks/${sha(lock)}`, { method: 'DELETE' })).status, 200);
  assert.equal(await room(at), 400_000, 'a lock removed gives its room back');
  const over = randomBytes(500_000);
  assert.equal((await post(at, `${id}/data/${sha(over)}`, over)).status, 507);
  assert.equal(await chunked(`${at}${id}/data/${sha(over)}`, over), 507);
  assert.equal(await exists(onDisk(root, id, `data/${sha(over)}`)), false);
  assert.deepEqual(await readdir(join(root, '.incoming')), []);

  // Started again, the space counts what it holds before it takes anything.
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  const again = await serveSpace({ space: root, port: 0, size });
  t.after(() => {
    again.closeAllConnections();
    return new Promise((done) => again.close(done));
  });
  const at2 = `http://127.0.0.1:${again.address().port}/`;
  assert.equal(await room(at2), 400_000);
  assert.equal((await post(at2, `${id}/data/${sha(over)}`, over)).status, 507);
  const fits = randomBytes(400_000);
  assert.equal((await post(at2, `${id}/data/${sha(fits)}`, fits)).status, 200);
  assert.equal(await room(at2), 0);

  // The host's page: the limit, the total, and each backup by its first 8 characters only.
  const page = await (await fetch(at2)).text();
  assert.match(page, new RegExp(`^1 backup, 1 MB used of 1 MB\\.\\n  ${id.slice(0, 8)}  1 MB, last written `, 'm'));
  assert.ok(!page.includes(id));
  assert.equal((await ask(at2, '')).status, 404, 'never through the lend');
});
