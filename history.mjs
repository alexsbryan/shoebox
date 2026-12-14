// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { debuglog } from 'node:util';

const trace = debuglog('frontdoor');
const FORMAT = 1;
// Rebuilding reads one diff and one listing per snapshot; four at once keeps a laptop usable.
const READERS_AT_ONCE = 4;

const empty = () => ({ format: FORMAT, snapshots: [], files: {} });
// A rewrite gives a snapshot a new id and keeps the first one as `original`, so that names it for good.
const originOf = (snapshot) => snapshot.original ?? snapshot.id;

// Each path's entries, one per snapshot where its contents changed: a version is a distinct content. Rebuilt from restic if lost.
export class History {
  constructor(keep) {
    this.file = join(keep, 'index.json');
    this.data = empty();
    this.ids = new Map();
    this.mtime = 0;
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'));
      this.data = data.format === FORMAT ? data : empty();
      if (data.format !== FORMAT) trace('index format %s is not ours; rebuilding', data.format);
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      trace('no readable index (%s); it is rebuilt from the repository', error.code ?? 'unreadable');
      this.data = empty();
    }
    this.mtime = (await stat(this.file).catch(() => null))?.mtimeMs ?? 0;
    this.#mapIds();
  }

  // Another process (forget) rewrote the index: read it again.
  async fresh() {
    const now = (await stat(this.file).catch(() => null))?.mtimeMs ?? 0;
    if (now === this.mtime) return false;
    trace('the index changed on disk; reading it again');
    await this.load();
    return true;
  }

  async save() {
    const temp = `${this.file}.tmp`;
    await writeFile(temp, JSON.stringify(this.data), { mode: 0o600 });
    await rename(temp, this.file);
    this.mtime = (await stat(this.file)).mtimeMs;
  }

  #mapIds() {
    this.ids = new Map(this.data.snapshots.map((s) => [s.origin, s.id]));
  }

  // Brings the index level with the repository: new snapshots are added; anything else starts it over.
  async sync(restic) {
    const repo = (await restic.snapshots()).sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    const known = this.data.snapshots;
    const prefix = known.length <= repo.length && known.every((s, i) => s.origin === originOf(repo[i]));
    if (!prefix) {
      trace('index and repository disagree (%d vs %d snapshots); rebuilding', known.length, repo.length);
      this.data = empty();
    }
    const kept = this.data.snapshots.length;
    let changed = !prefix;
    this.data.snapshots.forEach((s, i) => {
      if (s.id !== repo[i].id) changed = true;
      s.id = repo[i].id;
    });
    const fresh = repo.slice(kept);
    if (fresh.length) trace('indexing %d new snapshots', fresh.length);
    let active = 0;
    const waiting = [];
    const limited = async (read) => {
      while (active >= READERS_AT_ONCE) await new Promise((wake) => waiting.push(wake));
      active++;
      try {
        return await read();
      } finally {
        active--;
        waiting.shift()?.();
      }
    };
    const reads = fresh.map((snapshot, i) => {
      const before = i === 0 ? this.data.snapshots.at(-1)?.id : fresh[i - 1].id;
      return limited(() =>
        Promise.all([before ? restic.diff(before, snapshot.id) : null, restic.ls(snapshot.id)]),
      );
    });
    // Each read is awaited in order below; this only keeps a later failure from going unhandled meanwhile.
    for (const read of reads) read.catch(() => {});
    for (let i = 0; i < fresh.length; i++) {
      const [changes, nodes] = await reads[i];
      this.#add(fresh[i], changes, nodes);
      changed = true;
    }
    this.#mapIds();
    if (changed) await this.save();
    return fresh.length;
  }

  #add(snapshot, changes, nodes) {
    const files = this.data.files;
    const origin = originOf(snapshot);
    const t = Date.parse(snapshot.time);
    const byPath = new Map(nodes.filter((n) => n.type === 'file').map((n) => [n.path.slice(1), n]));
    const live = (path) => files[path] && files[path].at(-1).kind !== '-';
    const record = (path, kind, node) => {
      (files[path] ??= []).push(kind === '-' ? { o: origin, t, kind } : { o: origin, t, kind, size: node.size });
    };
    if (!changes) {
      for (const [path, node] of byPath) record(path, '+', node);
    } else {
      for (const { path: raw, modifier } of changes) {
        if (raw.endsWith('/')) continue;
        const path = raw.slice(1);
        const node = byPath.get(path);
        if (modifier === '-') {
          if (live(path)) record(path, '-');
        } else if (modifier === '+' || modifier === 'M' || modifier === 'T') {
          if (node) record(path, live(path) ? 'M' : '+', node);
          else if (live(path)) record(path, '-');
        }
      }
    }
    this.data.snapshots.push({ origin, id: snapshot.id, time: snapshot.time });
    trace('indexed snapshot %s', snapshot.id.slice(0, 8));
  }

  latest() {
    return this.data.snapshots.at(-1)?.origin ?? null;
  }

  live(path) {
    const entries = this.data.files[path];
    return Boolean(entries && entries.at(-1).kind !== '-');
  }

  // Newest first.
  versions(path) {
    return (this.data.files[path] ?? [])
      .filter((e) => e.kind !== '-')
      .map((e) => ({ version: e.o, at: e.t, size: e.size }))
      .reverse();
  }

  version(path, origin) {
    const entry = (this.data.files[path] ?? []).find((e) => e.o === origin && e.kind !== '-');
    const id = this.ids.get(origin);
    return entry && id ? { id, size: entry.size, at: entry.t } : null;
  }

  // Each saved path, its last version, and when a snapshot saw it go (null if none has: restic saves no empty folder).
  saved() {
    return Object.entries(this.data.files).map(([path, entries]) => {
      const last = entries.findLast((e) => e.kind !== '-');
      return {
        path,
        at: entries.at(-1).kind === '-' ? entries.at(-1).t : null,
        version: last.o,
        size: last.size,
        versions: entries.filter((e) => e.kind !== '-').length,
      };
    });
  }

  // Drops a path and everything under it; the repository was rewritten first.
  drop(path) {
    let versions = 0;
    for (const key of Object.keys(this.data.files)) {
      if (key === path || key.startsWith(`${path}/`)) {
        versions += this.data.files[key].filter((e) => e.kind !== '-').length;
        delete this.data.files[key];
      }
    }
    return versions;
  }

  count(path) {
    return (this.data.files[path] ?? []).filter((e) => e.kind !== '-').length;
  }

  under(path) {
    return Object.keys(this.data.files).filter((key) => key === path || key.startsWith(`${path}/`));
  }
}
