// SPDX-License-Identifier: AGPL-3.0-or-later
// Backing up to a friend and restoring with only the code, against a real space and real restic, svrngs stood in for.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ROOM_MARGIN, backupOnce, makeCode, openBackupKeep, parseCode, restoreBackup } from '../friend.mjs';
import { ResticFailed, Restic } from '../restic.mjs';
import { lend, space, stubAsk } from './helpers.mjs';

const files = async (dir) =>
  Object.fromEntries(
    await Promise.all(
      (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map(async (entry) => {
          const path = join(entry.parentPath, entry.name);
          return [path.slice(dir.length + 1), await readFile(path)];
        }),
    ),
  );

// Ann's folders, her keep folder, and Bea's space reached through a stand-in lend.
async function friends(t, options) {
  const { base, at, root } = await space(t, options);
  const through = await lend(t, at);
  const folder = join(base, 'Documents');
  await mkdir(join(folder, 'letters'), { recursive: true });
  await writeFile(join(folder, 'photo.jpg'), randomBytes(3 * 1024 ** 2));
  await writeFile(join(folder, 'letters', 'dear bea.txt'), 'Thanks for the space.\n');
  await writeFile(join(folder, '.DS_Store'), 'clutter');
  const keep = await openBackupKeep({ keep: join(base, 'keep'), friend: 'Bea', folders: [folder] });
  return { base, root, through, folder, keep, ask: stubAsk(through) };
}

test('a backup through the lend, then restored byte-exact on another computer with only the code', async (t) => {
  const { base, root, through, folder, keep, ask } = await friends(t);
  const shown = [];
  const onCode = (code) => shown.push(code);
  const first = await backupOnce({ ask, friend: 'Bea', folders: [folder], keep, onCode });
  assert.equal(first.is, 'done', first.words);
  assert.match(first.words, /^Backed up to Bea: 2 new and 0 changed of 2 files/);
  const code = (await readFile(join(keep, 'code'), 'utf8')).trim();
  assert.deepEqual(shown, [code]);
  assert.equal((await stat(join(keep, 'code'))).mode & 0o777, 0o600);
  assert.deepEqual(ask.asked, ['/v1/groups', '/v1/lends?namespace=g1', '/v1/play']);
  const again = await backupOnce({ ask, friend: 'Bea', folders: [folder], keep, onCode });
  assert.equal(shown.length, 1, 'the code is said once');
  assert.equal(again.words, 'No new or changed files since the last backup to Bea.');
  await writeFile(join(folder, 'letters', 'dear bea.txt'), 'Thanks again.\n');
  assert.equal((await backupOnce({ ask, friend: 'Bea', folders: [folder], keep })).is, 'done');

  // Cy's computer: no keep folder, only the code, and the same friend in the group.
  const to = join(base, 'elsewhere', 'restored');
  const done = await restoreBackup({ ask: stubAsk(through), code, friend: 'bea', to });
  assert.equal(done.target, to);
  const { '.DS_Store': clutter, ...kept } = await files(folder);
  assert.ok(clutter, 'the folder had clutter to leave out');
  const back = await files(join(to, folder));
  assert.deepEqual(Object.keys(back).sort(), Object.keys(kept).sort());
  for (const [path, bytes] of Object.entries(kept)) assert.ok(back[path].equals(bytes), path);
  const { id, password } = parseCode(code);
  const restic = new Restic(base, 'restic', { repo: `rest:${through}${id}/`, secret: password });
  assert.match(await restic.run('check', ['--read-data']), /no errors were found/);
  assert.deepEqual(await readdir(root), ['.incoming', id].sort());
});

test('forget --prune through the lend is refused, and loses nothing', async (t) => {
  const { through, folder, keep, ask } = await friends(t);
  await backupOnce({ ask, friend: 'Bea', folders: [folder], keep });
  await writeFile(join(folder, 'second.txt'), 'a second snapshot');
  await backupOnce({ ask, friend: 'Bea', folders: [folder], keep });
  const { id, password } = parseCode(await readFile(join(keep, 'code'), 'utf8'));
  const restic = new Restic(keep, 'restic', { repo: `rest:${through}${id}/`, secret: password });
  const before = JSON.parse(await restic.run('snapshots', ['--json']));
  assert.equal(before.length, 2);
  await assert.rejects(restic.run('forget', ['--keep-last', '1', '--prune']), (error) => {
    assert.ok(error instanceof ResticFailed);
    assert.match(error.message, /403/);
    return true;
  });
  await restic.unlock();
  assert.deepEqual(JSON.parse(await restic.run('snapshots', ['--json'])), before);
  assert.match(await restic.run('check', ['--read-data']), /no errors were found/);
});

test('an away friend is said plainly, before restic runs at all', async (t) => {
  const { base, folder, keep } = await friends(t);
  // Connect's answer while the friend's computer is off.
  const svrngs = createServer((_req, res) =>
    res
      .writeHead(502, { 'content-type': 'application/json', 'x-svrngs-refused': 'away' })
      .end('{"error":"the computer that lends this did not answer; try again later","kind":"away"}'),
  );
  svrngs.listen(0, '127.0.0.1');
  await once(svrngs, 'listening');
  t.after(() => svrngs.close());
  const at = `http://127.0.0.1:${svrngs.address().port}/`;
  const nowhere = join(base, 'no-restic-here');
  const away = await backupOnce({ ask: stubAsk(at), friend: 'Bea', folders: [folder], keep, bin: nowhere });
  assert.deepEqual(away, { is: 'away', words: 'Bea’s computer is away.' });
  // svrngs couldn't even list what Bea lends: Connect is never asked.
  const unlisted = stubAsk(at, { away: true });
  const unheard = await backupOnce({ ask: unlisted, friend: 'Bea', folders: [folder], keep, bin: nowhere });
  assert.equal(unheard.is, 'away');
  assert.ok(!unlisted.asked.includes('/v1/play'));
  await assert.rejects(
    restoreBackup({ ask: stubAsk(at), code: makeCode(), friend: 'Bea', to: join(base, 'r'), bin: nowhere }),
    /Bea’s computer is away\. Try again when it’s on\./,
  );
  assert.deepEqual(await readdir(base).then((names) => names.includes('r')), false);
});

test('a first run that fails once the backup is made still shows its code, and only then', async (t) => {
  const { base, folder, keep, ask } = await friends(t);
  const shown = [];
  const gone = join(base, 'not-there');
  await assert.rejects(backupOnce({ ask, friend: 'Bea', folders: [gone], keep, onCode: (code) => shown.push(code) }));
  assert.equal(shown.length, 1, 'the one code that opens the backup was said');
  assert.equal((await readFile(join(keep, 'code'), 'utf8')).trim(), shown[0]);
  await backupOnce({ ask, friend: 'Bea', folders: [folder], keep, onCode: (code) => shown.push(code) });
  assert.equal(shown.length, 1, 'and never again');
});

test('a full space is said plainly, before restic runs at all', async (t) => {
  const { base, folder, keep, ask } = await friends(t, { size: 10e6 });
  const full = await backupOnce({ ask, friend: 'Bea', folders: [folder], keep, bin: join(base, 'no-restic-here') });
  assert.deepEqual(full, { is: 'full', words: 'Bea’s space is full. Ask Bea to lend more with --size.' });
});

// Room enough to start, and 15 MB too little for the backup: it fills partway. The timeout catches a restic retrying.
const fills = 'a space that fills during a backup ends the run at once, saying so, and keeps nothing partial';
test(fills, { timeout: 60_000 }, async (t) => {
  const { root, folder, keep, ask } = await friends(t, { size: ROOM_MARGIN + 5e6 });
  await writeFile(join(folder, 'video.mov'), randomBytes(ROOM_MARGIN + 20e6));
  const start = Date.now();
  const shown = [];
  const ran = await backupOnce({ ask, friend: 'Bea', folders: [folder], keep, onCode: (code) => shown.push(code) });
  assert.equal(ran.words, 'Bea’s space filled up during this backup. Ask Bea to lend more with --size.');
  assert.match(shown[0], /^shoebox1-/, 'a first run still gives its code');
  assert.ok(Date.now() - start < 20_000, `took ${Date.now() - start} ms`);
  // A pack restic gave up on mid-send is dropped as its connection closes, a moment after restic exits.
  for (let i = 0; i < 40 && (await readdir(join(root, '.incoming'))).length; i++) await sleep(50);
  assert.deepEqual(await readdir(join(root, '.incoming')), []);
});

test('a restore never writes over a folder that is there', async (t) => {
  const { base, folder, keep, ask } = await friends(t);
  await backupOnce({ ask, friend: 'Bea', folders: [folder], keep });
  const code = await readFile(join(keep, 'code'), 'utf8');
  const there = join(base, 'there');
  await mkdir(there);
  await writeFile(join(there, 'mine.txt'), 'leave me');
  const asked = stubAsk('http://127.0.0.1:9/');
  await assert.rejects(
    restoreBackup({ ask: asked, code, friend: 'Bea', to: there }),
    /is there already\. Shoebox restores only into a new folder/,
  );
  assert.deepEqual(asked.asked, []);
  assert.deepEqual(await readdir(there), ['mine.txt']);
  // With no --to, a dated new folder in the current one.
  const cwd = process.cwd();
  process.chdir(base);
  t.after(() => process.chdir(cwd));
  const done = await restoreBackup({ ask, code, friend: 'Bea' });
  assert.match(done.target, /\/shoebox-restore-\d{4}-\d{2}-\d{2}$/);
  await assert.rejects(restoreBackup({ ask, code, friend: 'Bea' }), /is there already/);
  await rm(done.target, { recursive: true });
});

test('the backup code: one line holding the name and the password, read back however it is pasted', () => {
  const code = makeCode();
  assert.match(code, /^shoebox1-[0-9a-f]{32}-[0-9a-f]{32}$/);
  assert.notEqual(makeCode(), code);
  const { id, password } = parseCode(code);
  assert.deepEqual([`shoebox1-${id}-${password}`], [code]);
  assert.deepEqual(parseCode(`  ${code.toUpperCase().replace('SHOEBOX1', 'Shoebox1')}\n`), { id, password });
  for (const wrong of [
    '',
    undefined,
    code.slice(0, -1),
    `${code}0`,
    code.replace('shoebox1', 'shoebox2'),
    code.replace(/-/g, ' '),
    `${code} ${code}`,
    code.replace(/.$/, 'g'),
  ])
    assert.throws(() => parseCode(wrong), /That isn’t a backup code/, String(wrong));
});

test('the code is kept outside the folders backed up', async (t) => {
  const { folder } = await friends(t);
  await assert.rejects(
    openBackupKeep({ keep: join(folder, 'letters', 'keep'), friend: 'Bea', folders: [folder] }),
    /Keep the backup code outside the folders you back up/,
  );
  await assert.rejects(stat(join(folder, 'letters', 'keep')), { code: 'ENOENT' });
});
