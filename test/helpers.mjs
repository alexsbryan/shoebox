// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Door, openKeep } from '../door.mjs';
import { serveFrontDoor } from '../server.mjs';

export const who = (name) => ({
  'x-svrngs-key': 'a'.repeat(64),
  'x-svrngs-person': Buffer.from(name).toString('latin1'),
});

// A group folder and a keep folder in a fresh temporary directory, with a door over them.
export async function setup(t, { files = {}, ...options } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'frontdoor-test-')));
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
  const door = new Door(opened, options);
  t.after(() => door.close());
  return { base, folder, keep, door, put };
}

export async function serve(t, door, options = {}) {
  const server = await serveFrontDoor({ door, port: 0, ...options });
  t.after(() => new Promise((done) => server.close(done)));
  const at = `http://127.0.0.1:${server.address().port}`;
  const headers = options.preview ? {} : who('Zoë');
  const get = (path, params = {}, extra = headers) =>
    fetch(`${at}/${path}?${new URLSearchParams(params)}`, { headers: extra });
  const restore = (path, version, extra = { ...headers, 'x-frontdoor-write': '1' }) =>
    fetch(`${at}/api/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extra },
      body: JSON.stringify({ path, version }),
    });
  const add = (dir, name, body, { replace = false, extra = { ...headers, 'x-frontdoor-write': '1' } } = {}) =>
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
  (await readdir(folder, { recursive: true })).filter((name) => name.includes('.frontdoor-'));
