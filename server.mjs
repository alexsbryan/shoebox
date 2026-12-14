// SPDX-License-Identifier: AGPL-3.0-or-later
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { debuglog } from 'node:util';
import { Refused } from './folder.mjs';

export const LOOPBACK = '127.0.0.1';
const JSON_LIMIT = 16 * 1024;
const PAGE = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.js', ['index.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
// The page runs its own script and style files only: nothing inline, nothing from elsewhere.
export const PAGE_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
  "form-action 'self'; base-uri 'none'; frame-ancestors 'self'";
// Everything else the door sends: were a browser ever to render it, the sandbox runs no script.
export const DATA_POLICY = "default-src 'none'; sandbox";
const trace = debuglog('frontdoor');

const json = (res, status, body) =>
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));

function attachment(name) {
  const ascii = name.replace(/[^a-zA-Z0-9 ._()-]/g, '_');
  const utf8 = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

// Group files only ever leave as downloads, whatever they hold (rule 2).
const download = (res, name, size) =>
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-disposition': attachment(name),
    'content-length': size,
  });

async function readJson(req) {
  if (!req.headers['content-type']?.startsWith('application/json'))
    throw new Refused(400, 'Send that from the Front Door page.');
  if (Number(req.headers['content-length']) > JSON_LIMIT) throw new Refused(413, 'That request is too big.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > JSON_LIMIT) throw new Refused(413, 'That request is too big.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new Refused(400, 'That request could not be read. Reload the page and try again.');
  }
}

async function sendVersion(res, { child, size, name }) {
  let said = '';
  child.stderr.on('data', (chunk) => {
    said = (said + chunk).slice(-2000);
  });
  const ended = new Promise((done, fail) => {
    child.once('error', fail);
    child.once('close', done);
  });
  res.once('close', () => {
    if (child.exitCode === null) child.kill();
  });
  // Headers wait for the first bytes, so a restic that fails at once is a plain refusal, not a cut-off download.
  const chunks = child.stdout[Symbol.asyncIterator]();
  const first = await chunks.next();
  if (first.done) {
    const code = await ended;
    if (code !== 0) throw new Error(`restic dump exited ${code}: ${said.trim()}`);
  }
  download(res, name, size);
  if (!first.done) {
    res.write(first.value);
    await pipeline(Readable.from({ [Symbol.asyncIterator]: () => chunks }), res, { end: false });
  }
  const code = await ended;
  if (code !== 0) {
    console.error(`Front Door: a download stopped: restic dump exited ${code}: ${said.trim()}`);
    return res.destroy();
  }
  res.end();
}

export async function serveFrontDoor({ door, port = 4410, preview = false }) {
  async function handle(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', DATA_POLICY);
    const person = req.headers['x-svrngs-person'];
    const key = req.headers['x-svrngs-key'];
    if (preview) {
      // Only the literal local address works, even if another host name resolves here.
      if (key || person || req.headers.host !== `${LOOPBACK}:${req.socket.localPort}`)
        throw new Refused(403, 'Open the preview at its address on this computer.');
    } else if (!key || !person) {
      throw new Refused(403, 'Open Front Door from your group’s page.');
    }
    const who = preview ? 'You' : Buffer.from(person, 'latin1').toString('utf8');
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const ask = (name) => url.searchParams.get(name);
    if (req.method === 'POST') {
      // A form on another site can post here, but it cannot add this header: only the door's page sends it.
      if (req.headers['x-frontdoor-write'] !== '1') {
        trace('refused a %s without the page header', path);
        throw new Refused(403, 'Make changes from the Front Door page.');
      }
      if (path === '/api/restore') {
        const asked = await readJson(req);
        return json(res, 200, await door.restore({ path: asked.path, version: asked.version, person: who }));
      }
      if (path === '/api/add') {
        const length = Number(req.headers['content-length'] ?? 0);
        const body = req.iterator({ destroyOnReturn: false });
        const done = await door.add({
          dir: ask('dir') ?? '',
          name: ask('name'),
          body,
          length,
          person: who,
          replace: ask('replace') === '1',
        });
        return json(res, 201, done);
      }
    }
    if (req.method === 'GET') {
      const page = PAGE.get(path);
      if (page) {
        const bytes = await readFile(new URL(page[0], import.meta.url));
        res.setHeader('content-security-policy', PAGE_POLICY);
        return res.writeHead(200, { 'content-type': page[1] }).end(bytes);
      }
      if (path === '/api/list')
        return json(res, 200, { ...(await door.list(ask('dir') ?? '')), preview, limit: door.uploadLimit });
      if (path === '/api/versions') return json(res, 200, await door.versions(ask('path')));
      if (path === '/api/deleted') return json(res, 200, { files: await door.deleted() });
      if (path === '/api/file') {
        const { handle, size, name } = await door.openCurrent(ask('path'));
        download(res, name, size);
        return pipeline(handle.createReadStream(), res);
      }
      if (path === '/api/version') return sendVersion(res, await door.openVersion(ask('path'), ask('version')));
    }
    throw new Refused(404, 'Front Door could not find that.');
  }

  const server = createServer({ requestTimeout: 30 * 60_000 }, (req, res) => {
    handle(req, res).catch((error) => {
      if (error instanceof Refused) trace('%s %s: %s', req.method, req.url, error.message);
      else console.error(`Front Door: ${req.method} ${req.url}: ${error.message}`);
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (!req.complete) res.shouldKeepAlive = false;
      const status = error instanceof Refused ? error.status : 500;
      json(res, status, {
        words: status === 500 ? 'The computer running Front Door couldn’t finish that. Try again.' : error.message,
        ...(error.kind ? { kind: error.kind } : {}),
      });
    });
  });
  server.listen(port, LOOPBACK);
  await once(server, 'listening');
  return server;
}
