// SPDX-License-Identifier: AGPL-3.0-or-later
// A friend's space: restic's REST protocol over a folder. It never lists its backups, keeps every file it is
// given once and for good, and keeps only whole files.
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { constants, createReadStream } from 'node:fs';
import { link, mkdir, open, readdir, readFile, realpath, rm, stat, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { debuglog } from 'node:util';
import { Refused } from './folder.mjs';
import { LOOPBACK } from './server.mjs';

const trace = debuglog('shoebox');
export const SPACE_PORT = 4411;
// restic's packs are about 16 MiB by default; 256 MiB holds the largest --pack-size restic allows, 128 MiB.
export const BODY_LIMIT = 256 * 1024 ** 2;
// A backup's name: at least 128 random bits, in hex. Anything shorter is a name someone could guess.
export const ID = /^[0-9a-f]{32,128}$/;
// Every file restic names is named by the sha256 of its bytes.
const NAME = /^[0-9a-f]{64}$/;
const KINDS = ['data', 'keys', 'locks', 'snapshots', 'index'];
const INCOMING = '.incoming';
const V1 = 'application/vnd.x.restic.rest.v1';
const V2 = 'application/vnd.x.restic.rest.v2';
const NOT_HERE = 'Nothing is here by that name.';
// restic 0.19 takes 507 as final and stops the run; a 413 it would retry for 15 minutes.
const FULL = 'This space is full. Ask the friend who lends it for more room.';
// The room left, on the check a backup run makes first: Shoebox's own header, on none of restic's paths.
export const ROOM = 'x-shoebox-room';
const UNITS = { MB: 1e6, GB: 1e9, TB: 1e12 };

const absent = (error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
};

// restic's paths and nothing else: /<id>/, /<id>/config, /<id>/<kind>/ and /<id>/<kind>/<sha256>.
export function parsePath(pathname) {
  const [lead, id, kind, name, ...rest] = pathname.split('/');
  if (lead !== '' || !ID.test(id ?? '') || rest.length) return null;
  if (kind === '' && name === undefined) return { id };
  if (kind === 'config' && name === undefined) return { id, kind };
  if (!KINDS.includes(kind)) return null;
  if (name === '') return { id, kind, list: true };
  if (NAME.test(name ?? '')) return { id, kind, name };
  return null;
}

// Data files sit in folders by their first two characters, as rest-server keeps them.
const fileOf = (root, { id, kind, name }) =>
  kind === 'config'
    ? join(root, id, 'config')
    : join(root, id, kind, ...(kind === 'data' ? [name.slice(0, 2)] : []), name);

// One byte range, as restic asks for it; null serves the whole file, false can't be served.
export function parseRange(header, size) {
  const asked = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!asked || (asked[1] === '' && asked[2] === '')) return null;
  if (asked[1] === '') {
    const last = Number(asked[2]);
    return last === 0 || size === 0 ? false : { start: Math.max(0, size - last), end: size - 1 };
  }
  const start = Number(asked[1]);
  const end = asked[2] === '' ? size - 1 : Math.min(Number(asked[2]), size - 1);
  return start >= size || start > end ? false : { start, end };
}

// Decimal units, as disks are sold, so --size 200GB reads back as 200 GB.
export const sizeWords = (bytes) => {
  const [unit, per] = Object.entries(UNITS).findLast(([, per]) => bytes >= per) ?? ['KB', 1e3];
  return `${unit === 'KB' ? Math.ceil(bytes / per) : Number((bytes / per).toFixed(1))} ${unit}`;
};

// --size: a number and MB, GB or TB. None is no limit.
export function parseSize(text) {
  if (text === undefined) return undefined;
  const read = /^(\d+(?:\.\d+)?) ?(MB|GB|TB)$/i.exec(text.trim());
  if (!read || !(Number(read[1]) > 0)) throw new Error('Give --size as an amount in MB, GB or TB, such as --size 200GB.');
  return Math.floor(Number(read[1]) * UNITS[read[2].toUpperCase()]);
}

// Each backup's bytes and last write, walked from disk.
async function tally(root) {
  const backups = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID.test(entry.name)) continue;
    const backup = { id: entry.name, bytes: 0, last: 0 };
    for (const file of await readdir(join(root, entry.name), { withFileTypes: true, recursive: true })) {
      if (!file.isFile()) continue;
      const seen = await stat(join(file.parentPath, file.name)).catch(absent);
      if (!seen) continue;
      backup.bytes += seen.size;
      backup.last = Math.max(backup.last, seen.mtimeMs);
    }
    backups.push(backup);
  }
  return backups;
}

// What the space holds, for its host's eyes only. A backup is shown by its first 8 characters: the whole id opens it.
async function usage(root, used, size) {
  const backups = await tally(root);
  const limit = size === undefined ? 'with no limit' : `of ${sizeWords(size)}`;
  return [
    `Shoebox space in ${root}`,
    '',
    `${backups.length === 1 ? '1 backup' : `${backups.length} backups`}, ${sizeWords(used)} used ${limit}.`,
    ...backups.map(({ id, bytes, last }) => {
      const written = last ? `last written ${new Date(last).toLocaleString()}` : 'nothing written yet';
      return `  ${id.slice(0, 8)}  ${sizeWords(bytes)}, ${written}`;
    }),
    '',
    'Only you see this page. Each backup is encrypted with its owner’s code, so you can’t read them, and they',
    'can’t delete anything here through svrngs.',
    '',
  ].join('\n');
}

// `size` is how many bytes the space lends in all; undefined lends without a limit.
// Reads what is left of a request's body and keeps none of it; fails past `most` bytes or if the body is cut.
function drained(req, most) {
  return new Promise((done, fail) => {
    let got = 0;
    req.on('data', (chunk) => {
      got += chunk.length;
      if (got > most) fail(new Error('too much to drain'));
    });
    req.once('end', done).once('error', fail).once('close', () => (req.complete ? done() : fail(new Error('cut'))));
    req.resume();
  });
}

export async function serveSpace({ space, port = SPACE_PORT, limit = BODY_LIMIT, size }) {
  if (!space) throw new Error('Say which folder to lend with --space <folder>, such as --space ~/shoebox-space.');
  await mkdir(space, { recursive: true, mode: 0o700 });
  const root = await realpath(space);
  const incoming = join(root, INCOMING);
  // An upload a crash cut off is still here under its temporary name; it was never a backup's file.
  await rm(incoming, { recursive: true, force: true });
  await mkdir(incoming, { mode: 0o700 });
  // The one total the limit reads: walked once here, then added to as a file is kept and taken from as a lock goes.
  let used = (await tally(root)).reduce((sum, { bytes }) => sum + bytes, 0);
  // Bytes uploads under way have claimed, so uploads side by side can't pass the limit together.
  let pending = 0;
  const room = () => (size === undefined ? Infinity : Math.max(0, size - used - pending));
  trace('the space holds %d bytes; room for %d more', used, room());

  // Bytes go to a temporary name, then are linked into place whole: a cut upload leaves nothing (rule 3).
  async function save(req, at) {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) throw new Refused(413, `That is bigger than the ${sizeWords(limit)} a file can be here.`);
    // restic sends a kept file again after a lost answer: it adds nothing, though its bytes are still checked.
    const kept = Boolean(await stat(fileOf(root, at)).catch(absent));
    let held = 0;
    const hold = (bytes) => {
      if (kept) return;
      if (bytes > room()) {
        trace('refused %s: %d more bytes would pass the limit', at.kind, bytes);
        throw new Refused(507, FULL);
      }
      pending += bytes;
      held += bytes;
    };
    const temp = join(incoming, randomBytes(16).toString('hex'));
    const hash = createHash('sha256');
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      // With a Content-Length, a full space refuses before a byte is read; without one, at the chunk that passes it.
      if (Number.isInteger(declared)) hold(declared);
      let got = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        got += chunk.length;
        if (got > limit) throw new Refused(413, `That is bigger than the ${sizeWords(limit)} a file can be here.`);
        if (got > held) hold(got - held);
        hash.update(chunk);
        await handle.write(chunk);
      }
      if (!req.complete || (Number.isInteger(declared) && got !== declared))
        throw new Refused(400, 'The upload was cut off, so nothing was kept.');
      await handle.sync();
      await handle.close();
      return await place(temp, at, hash.digest('hex'), got);
    } catch (error) {
      await handle.close().catch(() => {});
      // A friend's computer going away mid-upload is ordinary: said in the trace, not as a fault.
      if (!req.complete && !(error instanceof Refused)) throw new Refused(400, 'The upload was cut off, so nothing was kept.');
      throw error;
    } finally {
      pending -= held;
      await rm(temp, { force: true });
    }
  }

  // Write-once (rule 2): a name is linked in only if nothing holds it, so no write ever replaces a kept file.
  // Only a file linked in counts toward the total: the same bytes sent again add nothing.
  async function place(temp, at, digest, bytes) {
    if (at.kind !== 'config' && digest !== at.name) {
      trace('refused %s/%s: its bytes hash to %s', at.kind, at.name, digest);
      throw new Refused(400, `Those bytes aren’t ${at.name}: their sha256 is ${digest}.`);
    }
    const file = fileOf(root, at);
    await mkdir(dirname(file), { recursive: true });
    try {
      await link(temp, file);
      used += bytes;
      trace('kept %s/%s', at.kind, at.name ?? '');
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    // Named by their hash, the same name is the same bytes: restic sending it again after a lost answer.
    if (at.kind !== 'config') return trace('%s/%s is kept already, the same bytes: a retry', at.kind, at.name);
    const [kept, sent] = await Promise.all([stat(file), stat(temp)]);
    if (kept.size === sent.size && (await readFile(file)).equals(await readFile(temp)))
      return trace('config is kept already, the same bytes: a retry');
    trace('refused a config other than the one kept');
    throw new Refused(403, 'This backup’s config is written once and can’t be changed.');
  }

  async function send(req, res, at) {
    const file = fileOf(root, at);
    const seen = await stat(file).catch(absent);
    if (!seen?.isFile()) throw new Refused(404, NOT_HERE);
    const range = parseRange(req.headers.range, seen.size);
    if (range === false)
      return res.writeHead(416, { 'content-range': `bytes */${seen.size}` }).end('That range is outside the file.');
    const headers = { 'content-type': 'application/octet-stream', 'accept-ranges': 'bytes' };
    if (range) {
      trace('range %d-%d of %s/%s', range.start, range.end, at.kind, at.name ?? '');
      headers['content-range'] = `bytes ${range.start}-${range.end}/${seen.size}`;
    }
    const { start = 0, end = seen.size - 1 } = range ?? {};
    res.writeHead(range ? 206 : 200, { ...headers, 'content-length': end - start + 1 });
    if (req.method === 'HEAD' || seen.size === 0) return res.end();
    await pipeline(createReadStream(file, { start, end }), res);
  }

  async function list(req, res, at) {
    const files = [];
    for (const entry of await readdir(join(root, at.id, at.kind), { withFileTypes: true, recursive: true })) {
      if (!entry.isFile() || !NAME.test(entry.name)) continue;
      const seen = await stat(join(entry.parentPath, entry.name)).catch(absent);
      if (seen) files.push({ name: entry.name, size: seen.size });
    }
    const v2 = (req.headers.accept ?? '').includes(V2);
    trace('listed %d %s files (%s)', files.length, at.kind, v2 ? 'v2' : 'v1');
    const body = JSON.stringify(v2 ? files : files.map((file) => file.name));
    res.writeHead(200, { 'content-type': v2 ? V2 : V1 }).end(req.method === 'HEAD' ? undefined : body);
  }

  async function handle(req, res) {
    res.setHeader('cache-control', 'no-store');
    const { pathname, searchParams } = new URL(req.url, 'http://space');
    // svrngs sets x-svrngs-key on every request it carries, over whatever the asker sent; with none, it's the host.
    // The host is also asked at this address by name, so a page on another name that resolves here reads nothing.
    const local = [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`];
    const host = !req.headers['x-svrngs-key'] && local.includes(req.headers.host);
    if (pathname === '/' && req.method === 'GET') {
      if (!host) {
        trace('a lent request asked for the space itself; it gets nothing (rule 1)');
        throw new Refused(404, NOT_HERE);
      }
      trace('the host asked how much is used');
      return res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end(await usage(root, used, size));
    }
    const at = parsePath(pathname);
    if (!at) {
      trace('refused %s %s: not a path restic makes', req.method, pathname.slice(0, 80));
      throw new Refused(404, NOT_HERE);
    }
    // On a found config and a 404 alike, so a first run learns the room too, and no id learns anything by it.
    if (at.kind === 'config' && size !== undefined) res.setHeader(ROOM, room());
    const repo = join(root, at.id);
    if (!at.kind) {
      if (req.method !== 'POST' || searchParams.get('create') !== 'true') throw new Refused(404, NOT_HERE);
      for (const kind of KINDS) await mkdir(join(repo, kind), { recursive: true, mode: 0o700 });
      trace('made a backup, or found it made');
      return res.writeHead(200).end();
    }
    // A backup nobody made is a 404 like any other: a wrong name learns nothing (rule 1).
    if (!(await stat(repo).catch(absent))?.isDirectory()) {
      trace('refused %s %s: no backup by that name', req.method, at.kind);
      throw new Refused(404, NOT_HERE);
    }
    if (req.method === 'GET' || req.method === 'HEAD') return at.list ? list(req, res, at) : send(req, res, at);
    if (req.method === 'POST' && !at.list) {
      await save(req, at);
      return res.writeHead(200).end();
    }
    if (req.method === 'DELETE' && at.kind === 'locks' && at.name) {
      try {
        const { size: bytes } = await stat(fileOf(root, at));
        await unlink(fileOf(root, at));
        used -= bytes;
      } catch (error) {
        if (absent(error) === null) throw new Refused(404, NOT_HERE);
      }
      trace('removed lock %s', at.name.slice(0, 8));
      return res.writeHead(200).end();
    }
    if (req.method === 'DELETE') {
      trace('refused DELETE %s: only locks are ever removed (rule 2)', at.kind);
      throw new Refused(403, 'Nothing here is deleted, except restic’s locks.');
    }
    throw new Refused(405, 'restic doesn’t ask that.');
  }

  const server = createServer({ requestTimeout: 30 * 60_000 }, (req, res) => {
    handle(req, res).catch((error) => {
      if (error instanceof Refused) trace('%s %s: %d %s', req.method, req.url.slice(0, 120), error.status, error.message);
      else console.error(`Shoebox space: ${req.method} ${req.url.slice(0, 120)}: ${error.message}`);
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      const status = error instanceof Refused ? error.status : 500;
      const answer = () =>
        res
          .writeHead(status, { 'content-type': 'text/plain; charset=utf-8' })
          .end(status === 500 ? 'The space couldn’t finish that. Try again.' : error.message);
      if (req.complete || req.destroyed) return answer();
      // svrngs takes an answer before the body's end as a cut connection, and tells restic 502, which it retries.
      // So a refusal waits for the body, up to a file's limit; past that, the connection is cut.
      res.shouldKeepAlive = false;
      drained(req, limit).then(answer, () => res.destroy());
    });
  });
  server.listen(port, LOOPBACK);
  await once(server, 'listening');
  return Object.assign(server, { root });
}
