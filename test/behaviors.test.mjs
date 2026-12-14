// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { lstat, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Door, forget, holdKeep } from '../door.mjs';
import { History } from '../history.mjs';
import { serve, setup, temps, who } from './helpers.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await check()) return;
  assert.fail(`timed out waiting for ${what}`);
}
async function repoSize(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) total += (await stat(join(entry.parentPath, entry.name))).size;
  return total;
}

test('a file changed several times shows that many versions, newest first; a touch is not a version', async (t) => {
  const { folder, door } = await setup(t);
  for (const text of ['one', 'two', 'three', 'four']) {
    await writeFile(join(folder, 'doc.txt'), text);
    await door.snapshot();
  }
  await utimes(join(folder, 'doc.txt'), new Date(), new Date(Date.now() + 5000));
  await door.snapshot();
  const { json, get } = await serve(t, door);
  const { body } = await json('api/versions', { path: 'doc.txt' });
  assert.equal(body.exists, true);
  assert.equal(body.versions.length, 4);
  const texts = [];
  for (const v of body.versions) texts.push(await (await get('api/version', { path: 'doc.txt', version: v.version })).text());
  assert.deepEqual(texts, ['four', 'three', 'two', 'one']);
  const listed = (await json('api/list', { dir: '' })).body.entries;
  assert.equal(listed.find((e) => e.name === 'doc.txt').versions, 4);
});

test('a file changed, deleted, re-created and changed: each version opens with its own bytes', async (t) => {
  const { folder, door } = await setup(t, { files: { 'keep.txt': 'k' } });
  const steps = ['made', 'changed', null, 're-created', 'changed again'];
  for (const text of steps) {
    if (text === null) await rm(join(folder, 'plan.txt'));
    else await writeFile(join(folder, 'plan.txt'), text);
    await door.snapshot();
  }
  const { json, get } = await serve(t, door);
  const { body } = await json('api/versions', { path: 'plan.txt' });
  const texts = [];
  for (const v of body.versions) texts.push(await (await get('api/version', { path: 'plan.txt', version: v.version })).text());
  assert.deepEqual(texts, ['changed again', 're-created', 'changed', 'made']);
  assert.deepEqual(door.history.data.files['plan.txt'].map((e) => e.kind), ['+', 'M', '-', '+', 'M']);
});

test('a deleted file is listed under Deleted files and can be restored, folders and all', async (t) => {
  const { folder, door } = await setup(t, { files: { 'trip/plan.txt': 'Saturday', 'keep.txt': 'k' } });
  await door.snapshot();
  await rm(join(folder, 'trip'), { recursive: true });
  await door.snapshot();
  const { json, restore } = await serve(t, door);
  const { body } = await json('api/deleted');
  assert.deepEqual(body.files.map((f) => f.path), ['trip/plan.txt']);
  const [gone] = body.files;
  const res = await restore(gone.path, gone.version);
  assert.equal(res.status, 200);
  const done = await res.json();
  assert.equal(done.action, 'restore');
  assert.equal(done.replaced, null);
  assert.equal(await readFile(join(folder, 'trip/plan.txt'), 'utf8'), 'Saturday');
  assert.deepEqual((await json('api/deleted')).body.files, []);
});

test('an emptied folder: every file is under Deleted files, before any snapshot, and each comes back', async (t) => {
  const files = { 'a.txt': 'a', 'b/c.txt': 'c', 'b/d.txt': 'd' };
  const { folder, door } = await setup(t, { files });
  await door.snapshot();
  const { json, restore } = await serve(t, door);
  await rm(join(folder, 'b'), { recursive: true });
  let gone = (await json('api/deleted')).body.files;
  assert.deepEqual(gone.map((f) => [f.path, f.at]), [['b/c.txt', null], ['b/d.txt', null]], 'seen before a snapshot');
  await rm(join(folder, 'a.txt'));
  assert.equal(await door.snapshot(), door.history.latest(), 'restic saves no empty snapshot; the last one stands');
  gone = (await json('api/deleted')).body.files;
  assert.equal(gone.length, 3);
  assert.equal((await json('api/list', { dir: '' })).body.deleted, 3);
  for (const file of gone) assert.equal((await restore(file.path, file.version)).status, 200);
  for (const [path, text] of Object.entries(files)) assert.equal(await readFile(join(folder, path), 'utf8'), text);
  assert.deepEqual((await json('api/deleted')).body.files, []);
});

test('a put-back is itself undoable, and an undo can be undone', async (t) => {
  const { folder, door } = await setup(t, { files: { 'doc.txt': 'first' } });
  await door.snapshot();
  await writeFile(join(folder, 'doc.txt'), 'second');
  await door.snapshot();
  const first = door.history.versions('doc.txt').at(-1).version;
  const { restore } = await serve(t, door);
  const put = await (await restore('doc.txt', first)).json();
  assert.equal(await readFile(join(folder, 'doc.txt'), 'utf8'), 'first');
  const undo = await (await restore('doc.txt', put.replaced)).json();
  assert.equal(await readFile(join(folder, 'doc.txt'), 'utf8'), 'second');
  await restore('doc.txt', undo.replaced);
  assert.equal(await readFile(join(folder, 'doc.txt'), 'utf8'), 'first');
  assert.deepEqual(
    door.history.versions('doc.txt').map((v) => v.size),
    [5, 6, 5, 6, 5],
    'every put-back is a version of its own',
  );
});

test('a 50 MB file put back arrives whole under its real name', async (t) => {
  const big = randomBytes(50 * 1024 * 1024);
  const { folder, door } = await setup(t, { files: { 'film (cut 2).mov': big } });
  await door.snapshot();
  await writeFile(join(folder, 'film (cut 2).mov'), 'replaced by mistake');
  await door.snapshot();
  const version = door.history.versions('film (cut 2).mov').at(-1).version;
  const { get, restore } = await serve(t, door);
  const download = await get('api/version', { path: 'film (cut 2).mov', version });
  assert.equal(download.headers.get('content-length'), String(big.length));
  assert.match(download.headers.get('content-disposition'), /filename\*=UTF-8''film%20%28cut%202%29\.mov$/);
  assert.equal(hash(Buffer.from(await download.arrayBuffer())), hash(big));
  assert.equal((await restore('film (cut 2).mov', version)).status, 200);
  assert.equal(hash(await readFile(join(folder, 'film (cut 2).mov'))), hash(big));
  assert.deepEqual(await temps(folder), []);
});

test('forget removes a path’s bytes from every snapshot, and the page no longer lists it', async (t) => {
  const { folder, keep, door } = await setup(t, { files: { 'diary.txt': randomBytes(5 << 20), 'other.txt': 'o1' } });
  await door.snapshot();
  await writeFile(join(folder, 'diary.txt'), randomBytes(5 << 20));
  await writeFile(join(folder, 'other.txt'), 'o2');
  await door.snapshot();
  await rm(join(folder, 'diary.txt'));
  await door.snapshot();
  const { json } = await serve(t, door);
  assert.equal((await json('api/deleted')).body.files[0].path, 'diary.txt');
  const before = await repoSize(door.restic.repo);
  const said = [];
  let asked;
  const done = await forget({
    keep,
    path: 'diary.txt',
    say: (words) => said.push(words),
    confirm: async (what) => {
      asked = what;
      return true;
    },
  });
  assert.deepEqual(asked, { path: 'diary.txt', versions: 2, files: 1 });
  assert.equal(done.still, false);
  const after = await repoSize(door.restic.repo);
  assert.ok(before - after > 9 << 20, `the repository went from ${before} to ${after} bytes`);
  assert.equal(done.after, after);
  for (const snapshot of await door.restic.snapshots()) {
    const paths = (await door.restic.ls(snapshot.id)).map((n) => n.path);
    assert.ok(!paths.includes('/diary.txt'), snapshot.id);
    assert.ok(paths.includes('/other.txt'));
  }
  assert.deepEqual((await json('api/deleted')).body.files, []);
  assert.deepEqual((await json('api/versions', { path: 'diary.txt' })).body.versions, []);
  assert.equal((await json('api/versions', { path: 'other.txt' })).body.versions.length, 2);
  await assert.rejects(lstat(join(keep, 'forgetting')), 'the pause ended');
});

test('forget asks first, and a no leaves everything as it was', async (t) => {
  const { keep, door } = await setup(t, { files: { 'a.txt': 'a' } });
  await door.snapshot();
  const done = await forget({ keep, path: 'a.txt', say: () => {}, confirm: async () => false });
  assert.equal(done, null);
  await door.ready();
  assert.equal(door.history.versions('a.txt').length, 1);
  await assert.rejects(forget({ keep, path: 'nothing.txt', say: () => {}, confirm: async () => true }), /Nothing called/);
});

test('while a forget runs, the page’s history waits and the loop takes no snapshot', async (t) => {
  const { folder, keep, door } = await setup(t, { files: { 'a.txt': 'a' } });
  await door.snapshot();
  const { json } = await serve(t, door);
  const forgetting = spawn('sleep', ['60']);
  t.after(() => forgetting.kill());
  await writeFile(join(keep, 'forgetting'), String(forgetting.pid));
  assert.equal((await json('api/versions', { path: 'a.txt' })).status, 503);
  assert.equal((await json('api/list', { dir: '' })).status, 200, 'the folder as it is now still shows');
  await writeFile(join(folder, 'a.txt'), 'changed');
  door.kick('test');
  await door.serial(() => {});
  assert.equal(door.history.data.snapshots.length, 1);
  // A pause file left by a forget that died is not a pause.
  await writeFile(join(keep, 'forgetting'), '999999');
  assert.equal((await json('api/versions', { path: 'a.txt' })).status, 200);
  await rm(join(keep, 'forgetting'));
});

test('the index is rebuilt from the repository when it is lost', async (t) => {
  const { folder, keep, door } = await setup(t, { files: { 'a.txt': 'a1', 'b/c.txt': 'c1' } });
  await door.snapshot();
  await writeFile(join(folder, 'a.txt'), 'a2');
  await rm(join(folder, 'b/c.txt'));
  await door.snapshot();
  await writeFile(join(folder, 'b/c.txt'), 'c3');
  await door.snapshot();
  const built = structuredClone(door.history.data);
  await rm(join(keep, 'index.json'));
  const again = new History(keep);
  await again.load();
  assert.equal(await again.sync(door.restic), 3);
  assert.deepEqual(again.data, built);
});

test('the loop snapshots soon after a change, junk alone wakes nothing, and crash leftovers go', async (t) => {
  const { folder, door } = await setup(t, { files: { 'a.txt': 'a' }, quiet: 200, longest: 5000, sweep: 3_600_000 });
  let backups = 0;
  const backup = door.restic.backup.bind(door.restic);
  door.restic.backup = (...args) => (backups++, backup(...args));
  await writeFile(join(folder, '.frontdoor-0123456789abcdef.tmp'), 'cut off');
  await door.start();
  assert.deepEqual(await temps(folder), [], 'a temporary file left by a crash is gone');
  const count = () => door.history.data.snapshots.length;
  await until(() => count() === 1, 'the first snapshot');
  await writeFile(join(folder, 'new.txt'), 'hello');
  await until(() => count() === 2, 'a snapshot after the change');
  await door.serial(() => {});
  const ran = backups;
  await writeFile(join(folder, '.DS_Store'), 'junk');
  await writeFile(join(folder, '~$new.docx'), 'lock');
  await wait(1500);
  await door.serial(() => {});
  assert.equal(backups, ran, 'junk alone ran no backup');
  assert.equal(count(), 2);
  assert.deepEqual(Object.keys(door.history.data.files).sort(), ['a.txt', 'new.txt']);
});

test('adding a file: a same name asks first, replacing keeps the old one, and big uploads are refused', async (t) => {
  const { folder, door } = await setup(t, { files: { 'notes/today.txt': 'mine' }, uploadLimit: 1000 });
  await door.snapshot();
  const { add, get } = await serve(t, door);
  const exists = await add('notes', 'today.txt', 'theirs');
  assert.equal(exists.status, 409);
  assert.equal((await exists.json()).kind, 'exists');
  const replaced = await add('notes', 'today.txt', 'theirs', { replace: true });
  assert.equal(replaced.status, 201);
  const done = await replaced.json();
  assert.equal(done.action, 'replace');
  assert.equal(await readFile(join(folder, 'notes/today.txt'), 'utf8'), 'theirs');
  const old = await get('api/version', { path: 'notes/today.txt', version: done.replaced });
  assert.equal(await old.text(), 'mine');
  assert.equal((await add('notes', 'big.bin', Buffer.alloc(2000))).status, 413);
  assert.equal((await add('notes', '.DS_Store', 'x')).status, 400);
  assert.equal((await add('notes', 'a/b', 'x')).status, 400);
  assert.equal((await add('missing', 'x.txt', 'x')).status, 404);
  assert.deepEqual((await readdir(join(folder, 'notes'))).sort(), ['today.txt']);
});

test('only requests through svrngs reach a lent door; a preview answers only its own address', async (t) => {
  const { door } = await setup(t, { files: { 'a.txt': 'a' } });
  const lent = await serve(t, door);
  assert.equal((await lent.get('api/list', { dir: '' }, {})).status, 403);
  assert.equal((await lent.get('api/list', { dir: '' })).status, 200);
  const preview = await serve(t, door, { preview: true });
  assert.equal((await preview.get('', {})).status, 200);
  assert.equal((await preview.get('api/list', { dir: '' }, who('Ren'))).status, 403);
  const elsewhere = request(`${preview.at}/api/list?dir=`, { headers: { host: 'elsewhere.invalid' } });
  const answered = new Promise((done) => elsewhere.once('response', done));
  elsewhere.end();
  const refused = await answered;
  refused.resume();
  assert.equal(refused.statusCode, 403);
});

test('a second start keeps the same history; a keep folder serves one group folder', async (t) => {
  const { base, folder, keep, door } = await setup(t, { files: { 'a.txt': 'a' } });
  await door.snapshot();
  await door.close();
  const { openKeep } = await import('../door.mjs');
  const opened = await openKeep({ folder, keep });
  assert.equal(opened.created, false);
  const again = new Door(opened);
  t.after(() => again.close());
  assert.equal(again.history.versions('a.txt').length, 1);
  assert.equal((await stat(join(keep, 'password'))).mode & 0o777, 0o600);
  await mkdir(join(base, 'Other'));
  await assert.rejects(openKeep({ folder: join(base, 'Other'), keep }), /keeps the history of/);
  const other = spawn('sleep', ['60']);
  t.after(() => other.kill());
  await writeFile(join(keep, 'running'), String(other.pid));
  await assert.rejects(holdKeep(keep), /running for .* already/);
  other.kill();
  await new Promise((done) => other.once('exit', done));
  const release = await holdKeep(keep);
  assert.equal(await readFile(join(keep, 'running'), 'utf8'), String(process.pid));
  await release();
  await rm(join(keep, 'password'));
  await assert.rejects(openKeep({ folder, keep }), /password file .* is missing/);
});

test('after an action, Tab goes from the message to its follow-up, then into the view', async () => {
  const page = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../index.js', import.meta.url), 'utf8');
  const at = (id) => page.indexOf(`id="${id}"`);
  assert.ok(at('said') > 0 && at('said') < at('act') && at('act') < at('folder-view'), 'message, Undo, then the views');
  assert.match(page, /<p id="said" role="status" tabindex="-1">/);
  assert.match(page, /<button id="act" type="button" aria-describedby="said" hidden>/);
  assert.match(script, /\$\('said'\)\.focus\(/);
  assert.match(page, /<nav id="where-nav" aria-label="Where you are" hidden>/, 'no trail at the top');
  assert.doesNotMatch(page + script, /\sstyle=|\.style\b|cssText|<style/, 'no inline style for the policy to refuse');
});
