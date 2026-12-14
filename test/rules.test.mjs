// SPDX-License-Identifier: AGPL-3.0-or-later
// The ten rules of the design, one test each. Each was watched failing with its rule planted out.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { lstat, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { forget, openKeep } from '../door.mjs';
import { Restic } from '../restic.mjs';
import { serve, setup, temps, who } from './helpers.mjs';

const root = new URL('..', import.meta.url);
const source = (name) => readFile(new URL(name, root), 'utf8');
const versionOf = (door, path, i = -1) => door.history.versions(path).at(i).version;

test('rule 1: reads and writes stay in the folder; .., absolute paths, NUL and links out are refused', async (t) => {
  const { base, folder, door, put } = await setup(t, { files: { 'a.txt': 'inside', 'd/x.txt': 'x one' } });
  await writeFile(join(base, 'secret.txt'), 'outside secret');
  await mkdir(join(base, 'elsewhere'));
  await symlink(join(base, 'secret.txt'), join(folder, 'out-file'));
  await symlink(join(base, 'elsewhere'), join(folder, 'out-dir'));
  await symlink('a.txt', join(folder, 'in-link'));
  await door.snapshot();
  const { get, restore, add } = await serve(t, door);
  for (const bad of ['../secret.txt', '/etc/hosts', 'a.txt\0', 'd/../../secret.txt', '..', 'd/./x.txt', 'd//x.txt']) {
    for (const route of ['api/file', 'api/versions', 'api/version']) {
      const res = await get(route, { path: bad, version: versionOf(door, 'a.txt') });
      assert.equal(res.status, 400, `${route} ${JSON.stringify(bad)}`);
    }
    assert.equal((await restore(bad, versionOf(door, 'a.txt'))).status, 400);
  }
  assert.equal((await get('api/list', { dir: '..' })).status, 400);
  const outFile = await get('api/file', { path: 'out-file' });
  assert.equal(outFile.status, 403);
  assert.doesNotMatch(await outFile.text(), /outside secret/);
  assert.equal((await get('api/list', { dir: 'out-dir' })).status, 403);
  assert.equal(await (await get('api/file', { path: 'in-link' })).text(), 'inside');
  const listed = await (await get('api/list', { dir: '' })).json();
  assert.deepEqual(
    listed.entries.filter((e) => e.name.startsWith('out-')).map((e) => e.kind),
    ['outside', 'outside'],
  );
  // Writes through a link that leads out land nowhere.
  assert.equal((await add('out-dir', 'dropped.txt', 'x')).status, 403);
  await put('d/x.txt', 'x two');
  await door.snapshot();
  await rm(join(folder, 'd'), { recursive: true });
  await symlink(join(base, 'elsewhere'), join(folder, 'd'));
  assert.equal((await restore('d/x.txt', versionOf(door, 'd/x.txt', 0))).status, 403);
  assert.deepEqual(await readdir(join(base, 'elsewhere')), []);
});

test('rule 2: group files leave only as downloads, and the page allows only its own scripts', async (t) => {
  const html = '<!doctype html><script>document.title = "ran on the door"</script>';
  const { door } = await setup(t, { files: { 'page.html': html } });
  await door.snapshot();
  const { get } = await serve(t, door);
  const now = await get('api/file', { path: 'page.html' });
  const then = await get('api/version', { path: 'page.html', version: versionOf(door, 'page.html') });
  for (const res of [now, then]) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition'), /^attachment; filename="page\.html"/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'; sandbox/);
    assert.equal(await res.text(), html);
  }
  const page = await get('', {});
  const policy = page.headers.get('content-security-policy');
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /script-src 'self'(;|$)/);
  assert.doesNotMatch(policy, /unsafe/);
  const markup = await page.text();
  assert.doesNotMatch(markup, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script');
  assert.doesNotMatch(markup, /\son[a-z]+=/, 'no inline handlers');
  assert.doesNotMatch(await source('index.js'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('rule 3: every write needs the header only the door’s page sends', async (t) => {
  const { folder, keep, door } = await setup(t, { files: { 'doc.txt': 'one' } });
  await door.snapshot();
  const v1 = versionOf(door, 'doc.txt');
  await writeFile(join(folder, 'doc.txt'), 'two');
  await door.snapshot();
  const { at, restore, add } = await serve(t, door);
  assert.equal((await restore('doc.txt', v1, who('Ren'))).status, 403);
  assert.equal((await add('', 'new.txt', 'hello', { extra: who('Ren') })).status, 403);
  // What a form on another site can send: a simple content type and no custom header.
  const form = await fetch(`${at}/api/restore`, {
    method: 'POST',
    headers: { ...who('Ren'), 'content-type': 'application/x-www-form-urlencoded' },
    body: `path=doc.txt&version=${v1}`,
  });
  assert.equal(form.status, 403);
  assert.equal(await readFile(join(folder, 'doc.txt'), 'utf8'), 'two');
  assert.deepEqual((await readdir(folder)).sort(), ['doc.txt']);
  await assert.rejects(lstat(join(keep, 'writes.log')));
  assert.equal((await restore('doc.txt', v1)).status, 200);
  assert.equal(await readFile(join(folder, 'doc.txt'), 'utf8'), 'one');
});

test('rule 4: a write lands under a temporary name and is renamed into place', async (t) => {
  const { folder, door } = await setup(t, { files: { 'doc.txt': 'first' } });
  await door.snapshot();
  const v1 = versionOf(door, 'doc.txt');
  await writeFile(join(folder, 'doc.txt'), 'second, longer');
  await door.snapshot();
  const before = await stat(join(folder, 'doc.txt'));
  const { at, restore } = await serve(t, door);
  assert.equal((await restore('doc.txt', v1)).status, 200);
  const after = await stat(join(folder, 'doc.txt'));
  assert.notEqual(after.ino, before.ino, 'a new file was renamed over the old one');
  assert.equal(await readFile(join(folder, 'doc.txt'), 'utf8'), 'first');
  assert.deepEqual(await temps(folder), []);

  // An upload cut off halfway leaves neither the file nor its temporary name.
  const req = request(`${at}/api/add?dir=&name=half.bin`, {
    method: 'POST',
    headers: { ...who('Ren'), 'x-frontdoor-write': '1', 'content-length': 1_000_000 },
  });
  req.on('error', () => {});
  req.write(Buffer.alloc(64 * 1024, 1));
  for (let i = 0; i < 100 && !(await temps(folder)).length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await temps(folder)).length, 1, 'the upload was being written under a temporary name');
  await assert.rejects(lstat(join(folder, 'half.bin')));
  req.destroy();
  for (let i = 0; i < 100 && (await temps(folder)).length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(await temps(folder), []);
  await assert.rejects(lstat(join(folder, 'half.bin')));
});

test('rule 5: the file a write replaces is snapshotted first, so a put-back can be undone', async (t) => {
  const { folder, door } = await setup(t, { files: { 'doc.txt': 'one' } });
  await door.snapshot();
  const v1 = versionOf(door, 'doc.txt');
  await writeFile(join(folder, 'doc.txt'), 'three, never snapshotted');
  const { get, restore } = await serve(t, door);
  const res = await restore('doc.txt', v1);
  assert.equal(res.status, 200);
  const { replaced } = await res.json();
  assert.ok(replaced, 'the put-back names the snapshot holding what it replaced');
  const back = await get('api/version', { path: 'doc.txt', version: replaced });
  assert.equal(await back.text(), 'three, never snapshotted');
  assert.equal((await restore('doc.txt', replaced)).status, 200);
  assert.equal(await readFile(join(folder, 'doc.txt'), 'utf8'), 'three, never snapshotted');
});

test('rule 6: each write is logged with who asked, when, the path and the snapshot it came from', async (t) => {
  const { folder, keep, door } = await setup(t, { files: { 'doc.txt': 'one' } });
  await door.snapshot();
  const v1 = versionOf(door, 'doc.txt');
  await writeFile(join(folder, 'doc.txt'), 'two');
  const { restore, add } = await serve(t, door);
  const started = Date.now();
  assert.equal((await restore('doc.txt', v1)).status, 200);
  assert.equal((await add('', 'new.txt', 'hello', { extra: { ...who('Ren'), 'x-frontdoor-write': '1' } })).status, 201);
  const lines = (await readFile(join(keep, 'writes.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  const [put, added] = lines;
  assert.equal(put.person, 'Zoë');
  assert.equal(put.action, 'put back');
  assert.equal(put.path, 'doc.txt');
  assert.equal(put.from, v1);
  assert.match(put.replaced, /^[0-9a-f]{64}$/);
  assert.ok(Date.parse(put.at) >= started - 1000 && Date.parse(put.at) <= Date.now());
  assert.equal(added.person, 'Ren');
  assert.equal(added.action, 'add');
  assert.equal(added.path, 'new.txt');
  assert.equal(added.from, null);
  assert.equal((await stat(join(keep, 'writes.log'))).mode & 0o777, 0o600);
});

test('rule 7: restic runs without a shell, with -- before paths, and odd names stay names', async (t) => {
  const args = new Restic('/keep').args('dump', ['--no-lock'], ['abc123', '/--help']);
  assert.deepEqual(args.slice(-3), ['--', 'abc123', '/--help']);
  for (const file of ['restic.mjs', 'door.mjs', 'server.mjs', 'history.mjs', 'folder.mjs', 'frontdoor.mjs']) {
    const text = await source(file);
    assert.doesNotMatch(text, /\bexecSync\b|\bexec\(|shell:\s*true|spawnSync/, file);
    for (const [, names] of text.matchAll(/import \{([^}]*)\} from 'node:child_process'/g))
      assert.deepEqual(names.split(',').map((n) => n.trim()).sort(), ['execFile', 'spawn'], file);
  }
  const names = ['$(touch PWNED)', '--help', '-rf', 'a;b', `it's "quoted"`, 'star*.txt', 'starX.txt', 'q?[x].txt', 'qax.txt'];
  const { base, folder, keep, door } = await setup(t, { files: Object.fromEntries(names.map((n) => [n, `old ${n}`])) });
  await door.snapshot();
  for (const name of names) await writeFile(join(folder, name), `new ${name}`);
  await door.snapshot();
  const { get, restore } = await serve(t, door);
  for (const name of names) {
    const versions = door.history.versions(name);
    assert.equal(versions.length, 2, name);
    const old = await get('api/version', { path: name, version: versions[1].version });
    assert.equal(await old.text(), `old ${name}`);
  }
  assert.equal((await restore('$(touch PWNED)', versionOf(door, '$(touch PWNED)'))).status, 200);
  assert.equal(await readFile(join(folder, '$(touch PWNED)'), 'utf8'), 'old $(touch PWNED)');
  for (const where of [base, folder, process.cwd()]) await assert.rejects(lstat(join(where, 'PWNED')));
  // Glob characters in a forgotten path match only that path.
  for (const path of ['star*.txt', 'q?[x].txt'])
    await forget({ keep, path, say: () => {}, confirm: async () => true });
  await door.ready();
  assert.equal(door.history.versions('starX.txt').length, 2);
  assert.equal(door.history.versions('qax.txt').length, 2);
  assert.equal(door.history.versions('star*.txt').length, 1, 'only the file as it is now is kept again');
  assert.equal(door.history.versions('q?[x].txt').length, 1);
});

test('rule 8: a keep folder inside the group’s folder is refused', async (t) => {
  const { base, folder } = await setup(t);
  for (const keep of [folder, join(folder, '.history'), join(folder, 'a/b/c')])
    await assert.rejects(openKeep({ folder, keep }), /outside the group's folder/, keep);
  await assert.rejects(lstat(join(folder, 'a')), 'nothing was made in the folder');
  await symlink(folder, join(base, 'link-to-group'));
  await assert.rejects(openKeep({ folder, keep: join(base, 'link-to-group', 'history') }), /outside the group's folder/);
  await assert.rejects(openKeep({ folder: join(base, 'link-to-group'), keep: join(folder, 'h') }), /outside/);
  assert.deepEqual(await readdir(folder), []);
});

test('rule 9: the lent page never exposes forget, the password, the repository or paths outside the folder', async (t) => {
  const { base, folder, keep, door } = await setup(t, { files: { 'doc.txt': 'one', 'sub/b.txt': 'b' } });
  await door.snapshot();
  await rm(join(folder, 'sub/b.txt'));
  await door.snapshot();
  const password = (await readFile(join(keep, 'password'), 'utf8')).trim();
  const { at, get, add } = await serve(t, door);
  const secrets = [base, folder, keep, password, 'restic', 'repo'];
  const bodies = [];
  const keepBody = async (res) => {
    bodies.push(`${res.status} ${JSON.stringify([...res.headers])} ${await res.text()}`);
    return res.status;
  };
  for (const page of ['', 'index.js', 'style.css']) await keepBody(await get(page));
  await keepBody(await get('api/list', { dir: '' }));
  await keepBody(await get('api/list', { dir: 'sub' }));
  await keepBody(await get('api/versions', { path: 'doc.txt' }));
  await keepBody(await get('api/deleted'));
  await keepBody(await add('', 'doc.txt', 'again'));
  for (const path of ['api/forget', 'api/password', 'password', 'repo/config', 'keep', 'api/repo', 'index.json', 'writes.log'])
    for (const method of ['GET', 'POST'])
      assert.equal(
        await keepBody(await fetch(`${at}/${path}`, { method, headers: { ...who('Zoë'), 'x-frontdoor-write': '1' } })),
        404,
        `${method} ${path}`,
      );
  assert.equal(await keepBody(await get('api/file', { path: '../keep/password' })), 400);
  // A restic failure is reported in plain words, never with restic's own message and paths.
  await rename(join(keep, 'password'), join(keep, 'password.away'));
  const failed = await get('api/version', { path: 'doc.txt', version: versionOf(door, 'doc.txt') });
  assert.equal(await keepBody(failed), 500);
  await rename(join(keep, 'password.away'), join(keep, 'password'));
  for (const body of bodies) for (const secret of secrets) assert.ok(!body.includes(secret), `${secret} in ${body.slice(0, 120)}`);
  const lent = (await Promise.all(['server.mjs', 'index.js', 'index.html'].map(source))).join('\n');
  assert.doesNotMatch(lent, /forget|password/i);
});

test('rule 10: junk is left out of snapshots; svrngs’s conflict copies are kept', async (t) => {
  const junk = ['.DS_Store', '~$report.docx', '.notes.txt.swp', 'notes.txt.swo', 'movie.mp4.part', 'big.zip.crdownload', '.frontdoor-0123abcd.tmp', 'sub/.DS_Store', 'sub/~$sheet.xlsx'];
  const kept = ['notes (conflict Bo).txt', 'report.docx', 'sub/sheet.xlsx'];
  const { door } = await setup(t, { files: Object.fromEntries([...junk, ...kept].map((n) => [n, n])) });
  await door.snapshot();
  assert.deepEqual(Object.keys(door.history.data.files).sort(), kept.sort());
  const nodes = await door.restic.ls(door.history.data.snapshots.at(-1).id);
  assert.deepEqual(nodes.filter((n) => n.type === 'file').map((n) => n.path.slice(1)).sort(), kept.sort());
  const listed = await door.list('');
  assert.deepEqual(listed.entries.map((e) => e.name), ['sub', 'notes (conflict Bo).txt', 'report.docx']);
});
