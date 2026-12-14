// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';
import { constants, watch } from 'node:fs';
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { debuglog } from 'node:util';
import {
  JUNK_PATTERNS,
  Refused,
  inside,
  isJunk,
  isStaged,
  place,
  relPath,
  resolveIn,
  stage,
  writableDir,
} from './folder.mjs';
import { History } from './history.mjs';
import { Restic } from './restic.mjs';

const trace = debuglog('frontdoor');
export const QUIET = 10_000;
// A folder that never goes quiet, such as a long copy, is still snapshotted this often.
export const LONGEST_WAIT = 120_000;
// svrngs walks each shared folder every 600 s, so a change fs.watch missed is caught on the same beat.
export const SWEEP = 600_000;
const PAUSE_RETRY = 30_000;
// Uploads stream to disk, not memory; 100 MiB covers phone videos and keeps a lend's upload in minutes.
export const UPLOAD_LIMIT = 100 * 1024 * 1024;
const NAME_BYTES = 255;

const PASSWORD = 'password';
const CLAIM = 'folder.json';
const WRITES = 'writes.log';
const PAUSE = 'forgetting';
const RUNNING = 'running';

const absent = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
};
const lstatOrNull = (path) => lstat(path).catch(absent);
const same = (a, b) =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;

// The real path of something that may not exist yet: its nearest existing parent, resolved, plus the rest.
async function nearestReal(path) {
  const rest = [];
  let at = resolve(path);
  for (;;) {
    try {
      return join(await realpath(at), ...rest.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT' || dirname(at) === at) throw error;
      rest.push(basename(at));
      at = dirname(at);
    }
  }
}

async function sizeOf(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) total += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return total;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

// One running Front Door per keep folder: two would both write the index. A pid left by a stopped one is no claim.
export async function holdKeep(keep) {
  const file = join(keep, RUNNING);
  const pid = Number((await readFile(file, 'utf8').catch(() => '')).trim());
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid))
    throw new Error(`Front Door is running for ${keep} already (process ${pid}). Stop it first, or use it.`);
  await writeFile(file, String(process.pid), { mode: 0o600 });
  return () => rm(file, { force: true });
}

// True while a `frontdoor forget` in another process runs: its pid is in the pause file and it is alive.
export async function pausedBy(keep) {
  const pid = Number((await readFile(join(keep, PAUSE), 'utf8').catch(() => '')).trim());
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (alive(pid)) return true;
  trace('pause file names pid %d, which is gone; not paused', pid);
  return false;
}

async function readClaim(keep) {
  try {
    return JSON.parse(await readFile(join(keep, CLAIM), 'utf8')).folder;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function ensureRepository(keep, restic) {
  const password = join(keep, PASSWORD);
  const hasRepo = Boolean(await lstatOrNull(join(restic.repo, 'config')));
  const hasPassword = Boolean(await lstatOrNull(password));
  if (hasRepo && !hasPassword)
    throw new Error(
      `The password file ${password} is missing. Without it this history can't be read. ` +
        'Put it back, or choose a new --keep folder to start a new history.',
    );
  if (!hasPassword) {
    await writeFile(password, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' });
    trace('made a new password file');
  }
  await chmod(password, 0o600);
  if (hasRepo) return false;
  await restic.init();
  trace('made a new repository');
  return true;
}

// Opens the keep folder for one group folder: checks rule 8, makes the password and repository the first time.
export async function openKeep({ folder, keep, bin }) {
  if (!folder) throw new Error('Say which folder to keep with --folder, such as --folder ~/svrngs/<group>.');
  if (!keep) throw new Error('Say where to keep the history with --keep <folder>, outside the group’s folder.');
  const folderReal = await realpath(folder).catch(() => {
    throw new Error(`${folder} isn't there. Name the group's folder, such as ~/svrngs/<group>.`);
  });
  if (!(await stat(folderReal)).isDirectory()) throw new Error(`${folder} is a file, not a folder.`);
  const outside = (path) => {
    if (inside(folderReal, path)) {
      trace('refused keep %s: it is inside the folder', path);
      throw new Error(
        `Keep the history outside the group's folder: everything in ${folder} reaches everyone in the group. ` +
          `Choose another --keep, such as ~/frontdoor-${basename(folderReal)}.`,
      );
    }
  };
  // Checked before anything is made: a refused keep leaves no folder behind in the group's folder.
  outside(await nearestReal(keep));
  await mkdir(keep, { recursive: true, mode: 0o700 });
  const keepReal = await realpath(keep);
  const claimed = await readClaim(keepReal);
  if (claimed && claimed !== folderReal)
    throw new Error(`${keep} keeps the history of ${claimed}. Use a separate --keep for each folder.`);
  if (!claimed) await writeFile(join(keepReal, CLAIM), JSON.stringify({ folder: folderReal }), { mode: 0o600 });
  const restic = new Restic(keepReal, bin);
  await restic.check();
  const created = await ensureRepository(keepReal, restic);
  const history = new History(keepReal);
  await history.load();
  await history.sync(restic);
  return { folder: folderReal, keep: keepReal, restic, history, created, password: join(keepReal, PASSWORD) };
}

// One group folder's keeper: the snapshot loop, the readers the page uses, and the writes.
export class Door {
  #tail = Promise.resolve();
  #queued = false;
  #closed = false;
  #timers = new Set();

  constructor(opened, { quiet = QUIET, longest = LONGEST_WAIT, sweep = SWEEP, uploadLimit = UPLOAD_LIMIT } = {}) {
    Object.assign(this, opened);
    this.quiet = quiet;
    this.longest = longest;
    this.sweep = sweep;
    this.uploadLimit = uploadLimit;
  }

  // One restic writer at a time in this process: every backup, and every write's check-then-rename, runs here.
  serial(work) {
    const run = this.#tail.then(work);
    this.#tail = run.catch(() => {});
    return run;
  }

  // Only while holding serial(). Returns the snapshot that now holds the folder as it is.
  async #snapshot(why) {
    const id = await this.restic.backup(this.folder, JUNK_PATTERNS);
    if (!id) {
      trace('no snapshot (%s): nothing changed', why);
      return this.history.latest();
    }
    trace('snapshot %s (%s)', id.slice(0, 8), why);
    if (await pausedBy(this.keep)) {
      trace('a forget is running; it indexes snapshot %s', id.slice(0, 8));
      return null;
    }
    try {
      await this.history.sync(this.restic);
    } catch (error) {
      await this.history.load();
      throw error;
    }
    return this.history.latest();
  }

  snapshot(why = 'asked') {
    return this.serial(() => this.#snapshot(why));
  }

  // A write cut off by a crash leaves its temporary file in the folder, where it would reach everyone.
  async sweepStaged() {
    for (const entry of await readdir(this.folder, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile() || !isStaged(entry.name)) continue;
      trace('removing %s, left by a write that did not finish', entry.name);
      await rm(join(entry.parentPath, entry.name), { force: true });
    }
  }

  async start() {
    await this.sweepStaged();
    let timer = null;
    let first = 0;
    const fire = () => {
      this.#timers.delete(timer);
      timer = null;
      first = 0;
      this.kick('the folder changed, then went quiet');
    };
    try {
      this.watcher = watch(this.folder, { recursive: true }, (_event, name) => {
        if (name && String(name).split(/[/\\]/).some(isJunk)) return;
        const now = Date.now();
        first ||= now;
        clearTimeout(timer);
        this.#timers.delete(timer);
        timer = setTimeout(fire, Math.min(this.quiet, Math.max(0, first + this.longest - now)));
        this.#timers.add(timer);
      });
      this.watcher.on('error', (error) => {
        console.error(`Front Door stopped watching the folder (${error.message}). It still checks it every 10 minutes.`);
      });
    } catch (error) {
      console.error(`Front Door can't watch the folder (${error.message}). It checks it every 10 minutes instead.`);
    }
    this.sweeper = setInterval(() => this.kick('the regular check'), this.sweep);
    this.kick('starting');
  }

  kick(why) {
    if (this.#closed || this.#queued) return;
    this.#queued = true;
    this.serial(async () => {
      this.#queued = false;
      if (this.#closed) return;
      if (await pausedBy(this.keep)) {
        trace('a forget is running; snapshot (%s) waits %d ms', why, PAUSE_RETRY);
        const retry = setTimeout(() => {
          this.#timers.delete(retry);
          this.kick(why);
        }, PAUSE_RETRY);
        this.#timers.add(retry);
        return;
      }
      await this.history.fresh();
      if (!(await lstatOrNull(this.folder))?.isDirectory()) {
        console.error(`The folder ${this.folder} isn't there. Front Door waits for it and saves nothing meanwhile.`);
        return;
      }
      await this.#snapshot(why);
    }).catch((error) => console.error(`Front Door couldn't take a snapshot: ${error.message}`));
  }

  async close() {
    this.#closed = true;
    this.watcher?.close();
    clearInterval(this.sweeper);
    for (const timer of this.#timers) clearTimeout(timer);
    await this.#tail;
  }

  // Readers stop while a forget runs, and pick up the index it rewrote once it ends.
  async ready() {
    if (await pausedBy(this.keep))
      throw new Refused(503, 'The history is being tidied on the computer that keeps it. Try again in a minute.');
    await this.history.fresh();
  }

  async list(dir) {
    const rel = relPath(dir, { root: true });
    const real = await resolveIn(this.folder, rel);
    if (!(await stat(real)).isDirectory()) throw new Refused(404, 'That isn’t a folder.');
    const entries = [];
    for (const entry of await readdir(real, { withFileTypes: true })) {
      if (isJunk(entry.name)) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      let seen = await lstatOrNull(join(real, entry.name));
      if (!seen) continue;
      if (seen.isSymbolicLink()) {
        const target = await realpath(join(real, entry.name)).catch(() => null);
        if (!target || !inside(this.folder, target)) {
          trace('listing %s as a link that leads out', path);
          entries.push({ name: entry.name, kind: 'outside' });
          continue;
        }
        seen = await stat(target);
      }
      if (seen.isDirectory()) entries.push({ name: entry.name, kind: 'folder' });
      else if (seen.isFile())
        entries.push({
          name: entry.name,
          kind: 'file',
          size: seen.size,
          changed: seen.mtimeMs,
          versions: this.history.count(path),
        });
    }
    entries.sort((a, b) => (b.kind === 'folder') - (a.kind === 'folder') || a.name.localeCompare(b.name));
    return { dir: rel, entries, deleted: (await this.#gone()).length };
  }

  // The file as it is now, opened without following a link swapped in after the check.
  async openCurrent(path) {
    const rel = relPath(path);
    const real = await resolveIn(this.folder, rel);
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error) => {
      if (error.code === 'ELOOP') throw new Refused(403, 'That leads outside the group’s folder, so Front Door won’t open it.');
      throw error;
    });
    const seen = await handle.stat();
    if (!seen.isFile()) {
      await handle.close();
      throw new Refused(404, 'That isn’t a file.');
    }
    trace('sending the current %s (%d bytes)', rel, seen.size);
    return { handle, size: seen.size, name: basename(rel) };
  }

  async versions(path) {
    const rel = relPath(path);
    await this.ready();
    const now = await lstatOrNull(join(this.folder, rel));
    return { path: rel, exists: Boolean(now?.isFile()), versions: this.history.versions(rel) };
  }

  // Files with saved versions that aren't in the folder now, the latest gone first.
  async #gone() {
    const gone = [];
    for (const file of this.history.saved()) {
      if (!(await lstatOrNull(join(this.folder, file.path)))) gone.push(file);
    }
    return gone.sort((a, b) => (b.at ?? Infinity) - (a.at ?? Infinity) || a.path.localeCompare(b.path));
  }

  async deleted() {
    await this.ready();
    return this.#gone();
  }

  async openVersion(path, version) {
    const rel = relPath(path);
    await this.ready();
    const found = typeof version === 'string' ? this.history.version(rel, version) : null;
    if (!found) throw new Refused(404, 'That version isn’t in the history. Reload the page to see what is.');
    trace('sending %s as of %s (%d bytes)', rel, version.slice(0, 8), found.size);
    return { child: this.restic.dump(found.id, `/${rel}`), size: found.size, name: basename(rel) };
  }

  async #dumpInto(found, rel, handle) {
    const child = this.restic.dump(found.id, `/${rel}`);
    let said = '';
    child.stderr.on('data', (chunk) => {
      said = (said + chunk).slice(-2000);
    });
    const ended = new Promise((done, fail) => {
      child.once('error', fail);
      child.once('close', done);
    });
    let written = 0;
    for await (const chunk of child.stdout) {
      await handle.write(chunk);
      written += chunk.length;
    }
    const code = await ended;
    if (code !== 0) throw new Error(`restic dump exited ${code}: ${said.trim()}`);
    if (written !== found.size) throw new Error(`restic dump gave ${written} bytes of ${found.size}`);
  }

  // Rule 5: the file about to be replaced is in a snapshot first, checked in the index, not assumed.
  async #keepCurrent(rel, target) {
    let before = await lstatOrNull(target);
    if (!before) return null;
    if (!before.isFile())
      throw new Refused(409, `${basename(rel)} is a folder or a link here now, so Front Door left it alone.`);
    for (let tries = 0; tries < 3; tries++) {
      const held = await this.#snapshot(`before replacing ${rel}`);
      const after = await lstatOrNull(target);
      if (!after) return null;
      if (same(before, after)) {
        if (!held || !this.history.live(rel))
          throw new Refused(409, `Front Door couldn’t save the current ${basename(rel)} first, so it left it as it is.`);
        const version = this.history.versions(rel)[0].version;
        trace('the current %s is version %s, in snapshot %s', rel, version.slice(0, 8), held.slice(0, 8));
        return version;
      }
      trace('%s changed during the snapshot; taking another', rel);
      before = after;
    }
    throw new Refused(409, `${basename(rel)} is changing right now. Try again in a minute.`);
  }

  async #log(entry) {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
    await appendFile(join(this.keep, WRITES), `${line}\n`, { mode: 0o600 });
    trace('logged %s of %s by %s', entry.action, entry.path, entry.person);
  }

  // Put back an old version, or bring back a deleted file. The replaced file stays a version: it can be undone.
  async restore({ path, version, person }) {
    const rel = relPath(path);
    await this.ready();
    const found = typeof version === 'string' ? this.history.version(rel, version) : null;
    if (!found) throw new Refused(404, 'That version isn’t in the history. Reload the page to see what is.');
    const dir = await writableDir(this.folder, rel, true);
    const target = join(dir, basename(rel));
    const temp = await stage(dir, (handle) => this.#dumpInto(found, rel, handle));
    try {
      return await this.serial(async () => {
        const replaced = await this.#keepCurrent(rel, target);
        await place(temp, target);
        const saved = await this.#snapshot(`after putting back ${rel}`);
        const action = replaced ? 'put back' : 'restore';
        await this.#log({ person, action, path: rel, from: version, replaced, saved });
        return { path: rel, action, from: version, at: found.at, replaced };
      });
    } finally {
      await rm(temp, { force: true });
    }
  }

  // Add a file from the page. A same-named file is replaced only when asked, and kept as a version first.
  async add({ dir, name, body, length, person, replace }) {
    if (
      typeof name !== 'string' ||
      !name ||
      Buffer.byteLength(name) > NAME_BYTES ||
      name.includes('/') ||
      /\p{Cc}/u.test(name)
    )
      throw new Refused(400, 'That file name can’t be used here. Rename it and try again.');
    if (isJunk(name))
      throw new Refused(400, 'Files named like that are left out of the history. Rename it and try again.');
    const folderRel = relPath(dir ?? '', { root: true });
    const rel = relPath(folderRel ? `${folderRel}/${name}` : name);
    if (length > this.uploadLimit) throw new Refused(413, 'That file is too big to add here.');
    await this.ready();
    const into = await writableDir(this.folder, rel, false);
    const target = join(into, name);
    if (!replace && (await lstatOrNull(target)))
      throw new Refused(409, `There’s already a file called ${name} here.`, 'exists');
    const limit = this.uploadLimit;
    const temp = await stage(into, async (handle) => {
      let size = 0;
      for await (const chunk of body) {
        size += chunk.length;
        if (size > limit) throw new Refused(413, 'That file is too big to add here.');
        await handle.write(chunk);
      }
      trace('received %d bytes for %s', size, rel);
    });
    try {
      return await this.serial(async () => {
        if (!replace && (await lstatOrNull(target)))
          throw new Refused(409, `There’s already a file called ${name} here.`, 'exists');
        const replaced = await this.#keepCurrent(rel, target);
        await place(temp, target);
        const saved = await this.#snapshot(`after adding ${rel}`);
        const action = replaced ? 'replace' : 'add';
        await this.#log({ person, action, path: rel, from: null, replaced, saved });
        return { path: rel, action, replaced };
      });
    } finally {
      await rm(temp, { force: true });
    }
  }
}

// Forget, from the host's terminal only: every snapshot is rewritten without the path, then pruned.
export async function forget({ keep, path, bin, say, confirm }) {
  const keepReal = await realpath(keep).catch(() => {
    throw new Error(`${keep} isn't there. Name the --keep folder Front Door runs with.`);
  });
  const folder = await readClaim(keepReal);
  if (!folder) throw new Error(`${keep} isn't a Front Door keep folder.`);
  const rel = relPath(path.replace(/^\/+/, ''));
  if (/\p{Cc}/u.test(rel)) throw new Error('Front Door can’t forget a name with control characters in it.');
  const history = new History(keepReal);
  await history.load();
  const paths = history.under(rel);
  if (!paths.length) throw new Error(`Nothing called ${rel} is in the history.`);
  const versions = paths.reduce((n, p) => n + history.count(p), 0);
  if (!(await confirm({ path: rel, versions, files: paths.length }))) return null;
  const pause = join(keepReal, PAUSE);
  if (await pausedBy(keepReal)) throw new Error('Another forget is running. Wait for it, then try again.');
  await writeFile(pause, String(process.pid), { mode: 0o600 });
  try {
    const opened = await openKeep({ folder, keep: keepReal, bin });
    const before = await sizeOf(opened.restic.repo);
    say(`Removing ${rel} from every snapshot…`);
    await opened.restic.unlock();
    await opened.restic.rewrite(`/${rel}`);
    say('Freeing the space…');
    await opened.restic.prune();
    await opened.history.sync(opened.restic);
    opened.history.drop(rel);
    await opened.history.save();
    const still = Boolean(await lstatOrNull(join(folder, rel)));
    if (still) await new Door(opened).snapshot('keeping the current file after a forget');
    const after = await sizeOf(opened.restic.repo);
    trace('forgot %s: %d versions, %d -> %d bytes', rel, versions, before, after);
    return { path: rel, versions, before, after, still };
  } finally {
    await rm(pause, { force: true });
  }
}

// A throwaway folder with a few files and versions, so the page can be tried with no group.
export async function makePreview(bin) {
  const base = await mkdtemp(join(tmpdir(), 'frontdoor-preview-'));
  const folder = join(base, 'Preview');
  await mkdir(join(folder, 'Recipes'), { recursive: true });
  const put = (name, text) => writeFile(join(folder, name), text);
  await put('Shopping list.txt', 'Eggs\nRice\n');
  await put('Recipes/Soup.md', '# Soup\n\nOnions, stock, time.\n');
  await put('Old plans.txt', 'Picnic on Saturday.\n');
  const opened = await openKeep({ folder, keep: join(base, 'keep'), bin });
  const door = new Door(opened);
  await door.snapshot('preview, first');
  await put('Shopping list.txt', 'Eggs\nRice\nLemons\n');
  await put('Recipes/Soup.md', '# Soup\n\nOnions, stock, time. Salt at the end.\n');
  await door.snapshot('preview, second');
  await rm(join(folder, 'Old plans.txt'));
  await put('Shopping list.txt', 'Rice\nLemons\nBread\n');
  await door.snapshot('preview, third');
  return { base, door };
}
