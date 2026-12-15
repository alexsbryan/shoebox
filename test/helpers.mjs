// SPDX-License-Identifier: AGPL-3.0-or-later
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Box, openKeep } from '../box.mjs';
import { serveShoebox } from '../server.mjs';
import { serveSpace } from '../space.mjs';

export const who = (name) => ({
  'x-svrngs-key': 'a'.repeat(64),
  'x-svrngs-person': Buffer.from(name).toString('latin1'),
});

// A group folder and a keep folder in a fresh temporary directory, with a box over them.
export async function setup(t, { files = {}, ...options } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'shoebox-test-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const folder = join(base, 'Group');
  const keep = join(base, 'keep');
  await mkdir(folder);
  const put = async (name, data) => {
    await mkdir(dirname(join(folder, name)), { recursive: true });
    await writeFile(join(folder, name), data);
  };
  for (const [name, data] of Object.entries(files)) await put(name, data);
  const opened = await openKeep({ folder, keep });
  const box = new Box(opened, options);
  t.after(() => box.close());
  return { base, folder, keep, box, put };
}

export async function serve(t, box, options = {}) {
  const server = await serveShoebox({ box, port: 0, ...options });
  t.after(() => new Promise((done) => server.close(done)));
  const at = `http://127.0.0.1:${server.address().port}`;
  const headers = options.preview ? {} : who('Zoë');
  const get = (path, params = {}, extra = headers) =>
    fetch(`${at}/${path}?${new URLSearchParams(params)}`, { headers: extra });
  const restore = (path, version, extra = { ...headers, 'x-shoebox-write': '1' }) =>
    fetch(`${at}/api/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extra },
      body: JSON.stringify({ path, version }),
    });
  const add = (dir, name, body, { replace = false, extra = { ...headers, 'x-shoebox-write': '1' } } = {}) =>
    fetch(`${at}/api/add?${new URLSearchParams({ dir, name, ...(replace ? { replace: '1' } : {}) })}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', ...extra },
      body,
    });
  const json = async (path, params) => {
    const res = await get(path, params);
    return { status: res.status, body: await res.json() };
  };
  return { at, server, get, restore, add, json };
}

export const temps = async (folder) =>
  (await readdir(folder, { recursive: true })).filter((name) => name.includes('.shoebox-'));

// A friend's space in a fresh temporary directory.
export async function space(t, options = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'shoebox-space-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const server = await serveSpace({ space: join(base, 'space'), port: 0, ...options });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  return { base, root: server.root, at: `http://127.0.0.1:${server.address().port}/`, server };
}

// Stands in for svrngs's Connect: passes each request on with the headers svrngs sets, as a lend would.
// `cut(req)` returns how many body bytes to pass before cutting that request off, or undefined to pass it whole.
export async function lend(t, to, { cut = () => undefined, key = 'a'.repeat(64) } = {}) {
  const target = new URL(to);
  const server = createServer((req, res) => {
    const out = request(
      {
        host: target.hostname,
        port: target.port,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, 'x-svrngs-key': key, 'x-svrngs-person': 'Ann' },
      },
      (back) => {
        res.writeHead(back.statusCode, back.headers);
        back.pipe(res);
      },
    );
    out.on('error', () => res.destroy());
    // The asker gone mid-upload is gone for the space too, as through svrngs.
    req.on('close', () => req.complete || out.destroy());
    const after = cut(req);
    if (after === undefined) return req.pipe(out);
    let passed = 0;
    req.on('data', (chunk) => {
      if (passed >= after) return;
      const last = passed + chunk.length >= after;
      passed += chunk.length;
      // Once the space has the first bytes, the connection drops, as when a friend's computer goes away.
      out.write(chunk.subarray(0, after - (passed - chunk.length)), () => {
        if (last)
          setTimeout(() => {
            out.destroy();
            res.destroy();
          }, 200);
      });
    });
    req.on('end', () => passed < after && out.end());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  return `http://127.0.0.1:${server.address().port}/`;
}

// Stands in for `svrngs ask`: one group, where `person` lends the space, reached at `at`. `asked` logs each route.
export function stubAsk(at, { person = 'Bea', key = 'b'.repeat(64), away = false } = {}) {
  const asked = [];
  const ask = async (route, body) => {
    asked.push(route);
    if (route === '/v1/groups') return { groups: [{ id: 'g1', name: 'Friends' }] };
    if (route.startsWith('/v1/lends'))
      return away
        ? { lent: [], unanswered: [{ person, person_key: key, joined: 0 }] }
        : { lent: [{ person, key, name: 'shoebox-space', kind: 'shoebox-space' }], unanswered: [] };
    if (route === '/v1/play')
      return [{ person, key: body.on.key, name: body.on.name, at, open: { is: 'at' }, said: `Connect to ${at}.` }];
    throw new Error(`svrngs said: no route ${route}`);
  };
  return Object.assign(ask, { asked });
}
