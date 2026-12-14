// SPDX-License-Identifier: AGPL-3.0-or-later
const $ = (id) => document.getElementById(id);
const size = (bytes) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : `${+(bytes / 1024 ** 2).toFixed(1)} MiB`;
// The year only when it isn't this one: rows stay short enough for a phone.
function when(ms) {
  const at = new Date(ms);
  const year = at.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' };
  return at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...year });
}
const nameOf = (path) => path.split('/').at(-1);
const query = (params) => new URLSearchParams(params).toString();
const QUIET_REFRESH = 10_000;
const LOST = 'Front Door isn’t answering. Check your connection, then try again.';

let limit;
let seen = '';
let ids = 0;
const VIEWS = ['folder', 'versions', 'deleted'];

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// A time that never breaks across lines, so "7:47 AM" doesn't split at a phone's edge.
function stamp(ms) {
  return el('time', { dateTime: new Date(ms).toISOString(), textContent: when(ms) });
}

const count = (n) => (n === 1 ? '1 version' : `${n} versions`);

// Tell what happened, with at most one follow-up (such as Undo), and bring it into view.
function say(words, action) {
  $('said').textContent = words;
  $('act').hidden = !action;
  if (action) {
    $('act').textContent = action.label;
    $('act').onclick = action.run;
  }
  if (words) $('said').focus({ preventScroll: false });
}

function where() {
  const asked = new URLSearchParams(location.hash.slice(1));
  if (asked.has('file')) return { view: 'versions', path: asked.get('file') };
  if (asked.has('deleted')) return { view: 'deleted' };
  return { view: 'folder', dir: asked.get('dir') ?? '' };
}

async function get(path, params = {}) {
  const res = await fetch(`api/${path}?${query(params)}`);
  const answer = await res.json().catch(() => null);
  if (!res.ok) throw new Error(answer?.words ?? LOST);
  return answer;
}

// Only the door's own page sends this header, so another site can't make changes here.
async function post(path, params, body, type) {
  const res = await fetch(`api/${path}?${query(params)}`, {
    method: 'POST',
    headers: { 'x-frontdoor-write': '1', 'content-type': type },
    body,
  });
  const answer = await res.json().catch(() => null);
  return { ok: res.ok, answer: answer ?? { words: LOST } };
}

function fileRow(dir, entry) {
  const path = dir ? `${dir}/${entry.name}` : entry.name;
  const id = `n${ids++}`;
  const name = el('a', { id, href: `api/file?${query({ path })}`, textContent: entry.name });
  const versions = entry.versions
    ? el('a', { href: `#${query({ file: path })}`, textContent: count(entry.versions) })
    : 'not saved yet';
  if (entry.versions) versions.setAttribute('aria-describedby', id);
  const meta = el('span', { className: 'meta' }, `${size(entry.size)} · changed `, stamp(entry.changed), ' · ', versions);
  return el('li', {}, name, ' ', meta);
}

function folderRow(dir, entry) {
  if (entry.kind === 'folder') {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    return el('li', {}, el('a', { href: `#${query({ dir: path })}`, textContent: `${entry.name}/` }));
  }
  if (entry.kind === 'outside')
    return el('li', {}, entry.name, ' ', el('span', { className: 'meta', textContent: 'a link that leads outside the folder' }));
  return fileRow(dir, entry);
}

function showFolder(dir, list) {
  limit = list.limit;
  if (list.preview) $('intro').textContent = 'Preview on this computer, with an example folder. Try putting an old version back.';
  $('folder-title').textContent = dir ? nameOf(dir) : 'The group’s folder';
  const trail = [el('li', {}, el('a', { href: '#dir=', textContent: 'Folder' }))];
  dir.split('/').filter(Boolean).forEach((part, i, parts) => {
    const link = el('a', { href: `#${query({ dir: parts.slice(0, i + 1).join('/') })}`, textContent: part });
    if (i === parts.length - 1) link.setAttribute('aria-current', 'page');
    trail.push(el('li', {}, link));
  });
  $('trail').replaceChildren(...trail);
  // At the top the trail would be one link, the same as the Folder link above it.
  $('where-nav').hidden = !dir;
  const rows = list.entries.map((entry) => folderRow(dir, entry));
  $('entries').replaceChildren(...(rows.length ? rows : [el('li', { textContent: 'Nothing here yet.' })]));
  $('to-deleted').textContent = list.deleted ? `Deleted files (${list.deleted})` : 'Deleted files';
  $('add-help').textContent = `Up to ${size(limit)}. It reaches everyone in the group.`;
}

function showVersions(path, file) {
  const name = nameOf(path);
  $('versions-title').textContent = `Versions of ${name}`;
  const up = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const back = el('a', { href: `#${query({ dir: up })}`, textContent: up ? `Back to ${nameOf(up)}` : 'Back to the folder' });
  $('versions-where').replaceChildren(
    file.exists
      ? el('a', { href: `api/file?${query({ path })}`, textContent: `Download ${name} as it is now` })
      : `${name} isn’t in the folder now. Restore a version to bring it back.`,
    ' · ',
    back,
  );
  const rows = file.versions.map((version, i) => {
    const id = `v${ids++}`;
    const label = el('span', { id }, 'Saved ', stamp(version.at), i === 0 ? ' (latest)' : '');
    const meta = el('span', { className: 'meta', textContent: size(version.size) });
    const download = el('a', { href: `api/version?${query({ path, version: version.version })}`, textContent: 'Download' });
    download.setAttribute('aria-describedby', id);
    const acts = el('span', { className: 'acts' }, download);
    // The latest saved version of a file still in the folder is the file as it is: nothing to put back.
    if (i > 0 || !file.exists) {
      const restore = el('button', { type: 'button', textContent: file.exists ? 'Put this back' : 'Restore this one' });
      restore.setAttribute('aria-describedby', id);
      restore.onclick = () => putBack(path, version.version, version.at);
      acts.append(' ', restore);
    }
    return el('li', {}, label, ' ', meta, acts);
  });
  $('versions').replaceChildren(...(rows.length ? rows : [el('li', { textContent: 'No saved versions yet.' })]));
}

function showDeleted(files) {
  const rows = files.map((file) => {
    const id = `d${ids++}`;
    const label = el('strong', { id, textContent: file.path });
    const meta = el(
      'span',
      { className: 'meta' },
      ...(file.at ? ['deleted ', stamp(file.at)] : ['not in the folder now']),
      ` · ${count(file.versions)}`,
    );
    const restore = el('button', { type: 'button', textContent: 'Restore' });
    restore.setAttribute('aria-describedby', id);
    restore.onclick = () => putBack(file.path, file.version, file.at);
    const versions = el('a', { href: `#${query({ file: file.path })}`, textContent: 'Versions' });
    versions.setAttribute('aria-describedby', id);
    return el('li', {}, label, ' ', meta, el('span', { className: 'acts' }, restore, ' ', versions));
  });
  $('deleted').replaceChildren(...(rows.length ? rows : [el('li', { textContent: 'No deleted files.' })]));
}

// Draws the view the address names; a quiet refresh redraws only when something changed.
async function show({ moved = false } = {}) {
  const at = where();
  for (const view of VIEWS) $(`${view}-view`).hidden = view !== at.view;
  try {
    const data =
      at.view === 'folder'
        ? await get('list', { dir: at.dir })
        : at.view === 'versions'
          ? await get('versions', { path: at.path })
          : await get('deleted');
    const now = JSON.stringify([location.hash, data]);
    if (now !== seen || moved) {
      if (at.view === 'folder') showFolder(at.dir, data);
      else if (at.view === 'versions') showVersions(at.path, data);
      else showDeleted(data.files);
    }
    seen = now;
    $('status').textContent = '';
  } catch (error) {
    console.debug('frontdoor: the view could not be read', error);
    $('status').textContent = error.message;
  }
  if (moved) $(`${at.view}-title`).focus();
}

async function putBack(path, version, at, undoing = false) {
  const name = nameOf(path);
  say(undoing ? 'Undoing…' : 'Putting it back…');
  const { ok, answer } = await post('restore', {}, JSON.stringify({ path, version }), 'application/json').catch(
    () => ({ ok: false, answer: { words: LOST } }),
  );
  if (!ok) return say(answer.words);
  await show();
  if (undoing) return say(`Undone. ${name} is back as it was.`);
  if (!answer.replaced) return say(`Restored ${name}. It’s in the folder again.`);
  say(`Put back ${name} as saved ${when(at)}. The file it replaced is kept as a version.`, {
    label: 'Undo',
    run: () => putBack(path, answer.replaced, null, true),
  });
}

async function add(file, replace) {
  const { dir } = where();
  $('send').disabled = $('file').disabled = true;
  say(`Adding ${file.name}…`);
  try {
    const params = { dir: dir ?? '', name: file.name, ...(replace ? { replace: '1' } : {}) };
    const { ok, answer } = await post('add', params, file, 'application/octet-stream');
    if (answer.kind === 'exists')
      return say(`${answer.words} Replace it? The one there now is kept as a version.`, {
        label: `Replace ${file.name}`,
        run: () => add(file, true),
      });
    if (!ok) return say(answer.words);
    $('add').reset();
    await show();
    if (!answer.replaced) return say(`Added ${file.name}.`);
    say(`Replaced ${file.name}. The old one is kept as a version.`, {
      label: 'Undo',
      run: () => putBack(answer.path, answer.replaced, null, true),
    });
  } catch (error) {
    console.debug('frontdoor: the upload was not confirmed', error);
    say('Front Door couldn’t confirm that. Check the folder before trying again.');
  } finally {
    $('send').disabled = $('file').disabled = false;
  }
}

$('add').addEventListener('submit', (event) => {
  event.preventDefault();
  const file = $('file').files[0];
  if (!file) return say('Choose a file first.');
  if (limit && file.size > limit) return say(`Choose a file up to ${size(limit)}.`);
  void add(file, false);
});

window.addEventListener('hashchange', () => {
  say('');
  void show({ moved: true });
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void show();
});
setInterval(() => {
  if (!document.hidden) void show();
}, QUIET_REFRESH);
void show();
