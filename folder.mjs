// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { debuglog } from 'node:util';

const trace = debuglog('frontdoor');

export class Refused extends Error {
  constructor(status, words, kind) {
    super(words);
    this.status = status;
    this.kind = kind;
  }
}

// The temporary name stage() writes under.
export const isStaged = (name) => name.startsWith('.frontdoor-') && name.endsWith('.tmp');
// Left out of snapshots and listings. Passed as --exclude flags: restic expands `$` in an exclude file, where `~$*` matched nothing.
export const JUNK = [
  ['.DS_Store', (name) => name === '.DS_Store'],
  ['~$*', (name) => name.startsWith('~$')],
  ['*.swp', (name) => name.endsWith('.swp')],
  ['*.swo', (name) => name.endsWith('.swo')],
  ['*.part', (name) => name.endsWith('.part')],
  ['*.crdownload', (name) => name.endsWith('.crdownload')],
  ['.frontdoor-*.tmp', (name) => isStaged(name)],
];
export const JUNK_PATTERNS = JUNK.map(([pattern]) => pattern);
export const isJunk = (name) => JUNK.some(([, test]) => test(name));

// A path the page names, as segments under the folder: never absolute, never `..`, never NUL.
export function relPath(input, { root = false } = {}) {
  if (typeof input !== 'string' || input.length > 4096)
    throw new Refused(400, 'That path is not one Front Door can use.');
  if (input === '' && root) return '';
  // A backslash is a separator only on Windows; elsewhere it is a legal character in a file name.
  if (input.includes('\0') || input.startsWith('/') || (sep === '\\' && input.includes('\\')))
    throw new Refused(400, 'Name a file inside the group’s folder.');
  const parts = input.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..'))
    throw new Refused(400, 'Name a file inside the group’s folder.');
  return parts.join('/');
}

export const inside = (root, path) => path === root || path.startsWith(root + sep);

// The real path, which must stay in the folder: a symlink that leads out is refused here.
export async function resolveIn(root, rel) {
  let real;
  try {
    real = await realpath(join(root, rel));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      throw new Refused(404, 'That isn’t in the folder now.');
    throw error;
  }
  if (!inside(root, real)) {
    trace('refused %s: it resolves outside the folder', rel);
    throw new Refused(403, 'That leads outside the group’s folder, so Front Door won’t open it.');
  }
  return real;
}

// The directory a write lands in, made if it was deleted, each step checked to stay in the folder.
export async function writableDir(root, rel, create) {
  let dir = root;
  for (const part of rel.split('/').slice(0, -1)) {
    const next = join(dir, part);
    const seen = await lstat(next).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!seen) {
      if (!create) throw new Refused(404, 'That folder isn’t there now.');
      trace('making folder %s for a write', part);
      await mkdir(next);
    } else if (seen.isSymbolicLink()) {
      if (!inside(root, await realpath(next)))
        throw new Refused(403, 'That leads outside the group’s folder, so Front Door won’t write there.');
    } else if (!seen.isDirectory()) {
      throw new Refused(409, `${part} is a file here now, not a folder. Rename it, then try again.`);
    }
    dir = await realpath(next);
    if (!inside(root, dir))
      throw new Refused(403, 'That leads outside the group’s folder, so Front Door won’t write there.');
  }
  return dir;
}

// Bytes go to a temporary name beside the target first, so the folder never holds a half-written file.
export async function stage(dir, fill) {
  const temp = join(dir, `.frontdoor-${randomBytes(8).toString('hex')}.tmp`);
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  try {
    await fill(handle);
    await handle.sync();
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(temp, { force: true });
    throw error;
  }
  trace('staged %s', basename(temp));
  return temp;
}

export async function place(temp, target) {
  trace('renaming %s into place as %s', basename(temp), basename(target));
  await rename(temp, target);
}
