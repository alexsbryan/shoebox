// SPDX-License-Identifier: AGPL-3.0-or-later
// Backing up to a friend's space through svrngs, and getting it back anywhere in the group with only the code.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { debuglog } from 'node:util';
import { nearestReal } from './box.mjs';
import { JUNK_PATTERNS, inside } from './folder.mjs';
import { Restic, ResticFailed } from './restic.mjs';
import { ROOM } from './space.mjs';

const trace = debuglog('shoebox');
// The name a friend lends the space by: `svrngs share <port> --program shoebox-space`.
export const LEND = 'shoebox-space';
export const HOUR = 60 * 60_000;
// A friend who is away is asked again this soon: each ask costs one Connect, about 4 s.
export const AWAY_RETRY = 10 * 60_000;
// Connect waits about 4 s for an away friend's computer; a slow home link gets well past that.
const PROBE_WAIT = 60_000;
// Less room than this is a full space: a pack is about 16 MiB, and restic sends a few at once.
export const ROOM_MARGIN = 64 * 1024 ** 2;
const CODE = /^shoebox1-([0-9a-f]{32})-([0-9a-f]{32})$/;
const CODE_FILE = 'code';
// Written before the backup is made, renamed to CODE_FILE once it is: a run cut in between finds it and goes on.
const NEW_CODE_FILE = 'code.new';

const SHARE_HINT = `svrngs share 4411 --program ${LEND} --group <group>`;
const absent = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
};

// One line: a backup's name (128 bits) and its password (128 bits), both hex, so it can be copied by hand.
export const makeCode = () => `shoebox1-${randomBytes(16).toString('hex')}-${randomBytes(16).toString('hex')}`;

export function parseCode(text) {
  const read = CODE.exec(String(text ?? '').trim().toLowerCase());
  if (!read)
    throw new Error(
      'That isn’t a backup code. A backup code is one line that starts with shoebox1-, as Shoebox printed it.',
    );
  return { id: read[1], password: read[2] };
}

// `svrngs ask` through execFile: svrngs's answer, parsed, or an Error in words.
export function svrngsAsk(bin = 'svrngs') {
  return (route, body) =>
    new Promise((done, fail) => {
      const args = ['ask', route, ...(body === undefined ? [] : [JSON.stringify(body)])];
      trace('svrngs ask %s', route);
      execFile(bin, args, { encoding: 'utf8', maxBuffer: 16 * 1024 ** 2 }, (error, stdout, stderr) => {
        if (error?.code === 'ENOENT')
          return fail(new Error('svrngs isn’t installed on this computer. Shoebox reaches your friends through it.'));
        if (error?.code === 3) return fail(new Error('svrngs isn’t running on this computer. Start it, then try again.'));
        if (error) return fail(new Error(`svrngs said: ${(stderr || stdout).trim().slice(0, 500)}`));
        try {
          done(JSON.parse(stdout));
        } catch {
          fail(new Error(`svrngs answered ${route} with something Shoebox can’t read.`));
        }
      });
    });
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// The friend's space among your groups' lends: { key, person }, or { away } when their computer didn't answer.
export async function findSpace(ask, { friend, group }) {
  const { groups = [] } = await ask('/v1/groups');
  const asked = groups.filter((g) => !g.older && (!group || g.name === group || g.id === group));
  if (group && !asked.length) throw new Error(`You aren’t in a group called ${group} on this computer.`);
  const found = new Map();
  let away = false;
  for (const g of asked) {
    const lends = await ask(`/v1/lends?namespace=${encodeURIComponent(g.id)}`);
    for (const lend of lends.lent ?? [])
      if (lend.name === LEND && same(lend.person, friend)) found.set(lend.key, lend.person);
    if ((lends.unanswered ?? []).some((named) => same(named.person, friend))) away = true;
  }
  trace('%s lends %d space(s) here; away: %s', friend, found.size, away);
  if (found.size > 1)
    throw new Error(`More than one person called ${friend} lends a Shoebox space. Name the group with --group.`);
  if (found.size === 1) {
    const [[key, person]] = found;
    return { key, person };
  }
  if (away) return { away: true, person: friend };
  throw new Error(
    `${friend} lends no Shoebox space in your groups. Ask them to run \`node shoebox.mjs space --space <folder>\`, ` +
      `then \`${SHARE_HINT}\`.`,
  );
}

// svrngs's Connect for the space: the address a program on this computer reaches it at, or why not.
export async function connect(ask, key) {
  const plays = await ask('/v1/play', { on: { key, name: LEND } });
  const play = (Array.isArray(plays) ? plays : []).find((p) => p.key === key && p.name === LEND);
  trace('Connect for the space: %s', play?.open?.is ?? 'not listed');
  if (!play) throw new Error('svrngs didn’t open the space on this computer. Try again in a minute.');
  if (play.open?.is !== 'at') throw new Error(`svrngs says: ${play.said}`);
  return play.at;
}

// Asked before restic runs, so an away friend costs one quick ask, not 20 minutes of restic retrying.
export async function probe(at, id, { wait = PROBE_WAIT } = {}) {
  let res;
  try {
    res = await fetch(new URL(`${id}/config`, at), { signal: AbortSignal.timeout(wait) });
  } catch (error) {
    trace('the space did not answer: %s', error.message);
    return { is: 'unreached', words: 'Nothing answered at the space’s address on this computer.' };
  }
  const refused = res.headers.get('x-svrngs-refused');
  const said = await res.text();
  // No room header: a space with no limit, or one from before limits. Neither has run out.
  const room = res.headers.has(ROOM) ? Number(res.headers.get(ROOM)) : Infinity;
  trace('the space answered %d%s; room %d', res.status, refused ? `, svrngs refused: ${refused}` : '', room);
  if (res.ok) return { is: 'there', room };
  if (refused === 'away') return { is: 'away' };
  if (res.status === 404 && !refused) return { is: 'empty', room };
  let words = `it answered ${res.status}`;
  try {
    words = JSON.parse(said).error ?? words;
  } catch {}
  return { is: 'unreached', words: `svrngs says: ${words}` };
}

// The keep folder: the code, and restic's cache. Outside every folder backed up, so the code never rides along.
export async function openBackupKeep({ keep, friend, folders }) {
  const chosen = resolve(keep ?? join(homedir(), '.shoebox', `backup-to-${friend.replace(/[^\w.-]/g, '_')}`));
  const real = await nearestReal(chosen);
  for (const folder of folders)
    if (inside(folder, real))
      throw new Error(`Keep the backup code outside the folders you back up. Choose another --keep than ${chosen}.`);
  await mkdir(chosen, { recursive: true, mode: 0o700 });
  return realpath(chosen);
}

const readCode = async (file) => (await readFile(file, 'utf8').catch(absent))?.trim() || null;

const sizeWords = (bytes) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

// The space and its address, or a run's outcome that says why not.
async function reach({ ask, friend, group }) {
  const space = await findSpace(ask, { friend, group });
  if (space.away) return { outcome: { is: 'away', words: `${space.person}’s computer is away.` } };
  return { space, at: await connect(ask, space.key) };
}

// One backup run: { is: done|unchanged|away|full|failed, words }. onCode hears the code once, as it becomes the backup's.
export async function backupOnce({ ask, friend, group, folders, keep, bin, onCode }) {
  const reached = await reach({ ask, friend, group });
  if (reached.outcome) return reached.outcome;
  const { space, at } = reached;
  const name = space.person;
  let code = await readCode(join(keep, CODE_FILE));
  const fresh = !code;
  if (fresh) {
    code = await readCode(join(keep, NEW_CODE_FILE));
    if (!code) {
      code = makeCode();
      await writeFile(join(keep, NEW_CODE_FILE), `${code}\n`, { mode: 0o600, flag: 'wx' });
      trace('made a backup code');
    }
  }
  const { id, password } = parseCode(code);
  const seen = await probe(at, id);
  if (seen.is === 'away') return { is: 'away', words: `${name}’s computer is away.` };
  if (seen.is === 'unreached') return { is: 'failed', words: `Couldn’t reach ${name}’s space. ${seen.words}` };
  // restic isn't started at all: a run into a full space would only fail partway.
  if (seen.room < ROOM_MARGIN) {
    trace('the space has room for %d bytes, under the %d a run needs', seen.room, ROOM_MARGIN);
    return { is: 'full', words: `${name}’s space is full. Ask ${name} to lend more with --size.` };
  }
  const restic = new Restic(keep, bin, { repo: `rest:${new URL(`${id}/`, at)}`, secret: password });
  await restic.check();
  if (seen.is === 'empty') {
    if (!fresh)
      return {
        is: 'failed',
        words: `${name}’s space doesn’t hold your backup now. Ask ${name} whether their space runs with the same folder.`,
      };
    trace('making the backup at the space');
    await restic.init();
  }
  if (fresh) {
    await rename(join(keep, NEW_CODE_FILE), join(keep, CODE_FILE));
    // Said before the backup runs, so a first run that fails after this still shows the one code that opens it.
    onCode?.(code);
  }
  // Only locks whose process is gone are removed, such as one a run cut off by an outage left.
  await restic.unlock();
  let out;
  try {
    out = await restic.run(
      'backup',
      ['--json', '--skip-if-unchanged', ...JUNK_PATTERNS.map((p) => `--exclude=${p}`)],
      folders,
      { ok: [0, 3] },
    );
  } catch (error) {
    if (error instanceof ResticFailed && error.code === 12)
      return { is: 'failed', words: `The code in ${join(keep, CODE_FILE)} doesn’t open your backup at ${name}’s.` };
    // The space answers 507 when it is full; restic words it as in its rest.go, whatever reason phrase came with it.
    if (error instanceof ResticFailed && /unexpected HTTP response \(507\)/.test(error.message))
      return {
        is: 'failed',
        words: `${name}’s space filled up during this backup. Ask ${name} to lend more with --size.`,
      };
    throw error;
  }
  const lines = out.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  const summary = lines.find((line) => line.message_type === 'summary');
  if (!summary) throw new Error('restic backup gave no summary.');
  const unread = lines.filter((line) => line.message_type === 'error').length;
  const missed = unread ? ` ${unread} file${unread === 1 ? '' : 's'} couldn’t be read.` : '';
  const is = summary.snapshot_id ? 'done' : 'unchanged';
  // A folder above the ones backed up changing is a new snapshot too, of a few KB; for the person, nothing changed.
  if (!summary.files_new && !summary.files_changed)
    return { is, words: `No new or changed files since the last backup to ${name}.${missed}` };
  const sent = summary.data_added_packed ?? summary.data_added ?? 0;
  const words =
    `Backed up to ${name}: ${summary.files_new} new and ${summary.files_changed} changed ` +
    `of ${summary.total_files_processed} files, ${sizeWords(sent)} sent.${missed}`;
  return { is, words };
}

const today = () => new Date().toLocaleDateString('en-CA');

// Restores into a new folder only, so nothing on this computer is written over.
export async function restoreBackup({ ask, code, friend, group, to, snapshot = 'latest', bin }) {
  const { id, password } = parseCode(code);
  const target = resolve(to ?? `shoebox-restore-${today()}`);
  const taken = `${target} is there already. Shoebox restores only into a new folder, so nothing is written over. Name another with --to.`;
  if (await lstat(target).catch(absent)) throw new Error(taken);
  const reached = await reach({ ask, friend, group });
  if (reached.outcome) throw new Error(`${reached.outcome.words} Try again when it’s on.`);
  const { space, at } = reached;
  const seen = await probe(at, id);
  if (seen.is === 'away') throw new Error(`${space.person}’s computer is away. Try again when it’s on.`);
  if (seen.is === 'unreached') throw new Error(`Couldn’t reach ${space.person}’s space. ${seen.words}`);
  if (seen.is === 'empty') throw new Error(`${space.person}’s space holds no backup for that code.`);
  await mkdir(dirname(target), { recursive: true });
  try {
    await mkdir(target);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(taken);
    throw error;
  }
  // restic's cache goes in a temporary folder: a restore on a borrowed computer leaves nothing of the backup behind.
  const cache = await mkdtemp(join(tmpdir(), 'shoebox-restore-'));
  try {
    const restic = new Restic(cache, bin, { repo: `rest:${new URL(`${id}/`, at)}`, secret: password });
    await restic.check();
    let out;
    try {
      out = await restic.run('restore', ['--json', '--no-lock', '--overwrite', 'never', '--target', target], [snapshot]);
    } catch (error) {
      if (error instanceof ResticFailed && error.code === 12)
        throw new Error(`That code doesn’t open the backup at ${space.person}’s.`);
      throw error;
    }
    trace('restored: %s', out.trim().split('\n').at(-1));
    return {
      target,
      words: `Restored the backup from ${space.person}’s space into ${target}. Your folders are in it under their full path.`,
    };
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}

export const isFolder = async (path) => Boolean((await stat(path).catch(absent))?.isDirectory());
