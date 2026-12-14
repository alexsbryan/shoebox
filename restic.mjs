// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { debuglog } from 'node:util';

const trace = debuglog('shoebox');
// A snapshot listing of a large folder is one JSON line per file; 512 MiB is far past any group folder.
const OUTPUT_LIMIT = 512 * 1024 * 1024;
const INSTALL =
  'Install it with your package manager (`brew install restic`, ' +
  '`sudo apt install restic` and the like) or from https://restic.net, then run this again.';

export class ResticFailed extends Error {
  constructor(command, code, stderr) {
    super(`restic ${command} exited ${code}: ${stderr.trim().slice(0, 2000)}`);
    this.code = code;
  }
}

// Every restic glob character, escaped, so a forgotten path matches itself and nothing else.
export const literal = (path) => path.replace(/[\\*?[\]]/g, (c) => `\\${c}`);

const lines = (text) =>
  text
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));

// Our own RESTIC_* settings only: a stray RESTIC_PASSWORD_COMMAND in the shell would fight --password-file.
function environment(secret) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('RESTIC_')));
  return secret ? { ...env, RESTIC_PASSWORD: secret } : env;
}

export class Restic {
  // A friend's backup gives its repository's address and its password from the backup code, never a file.
  constructor(keep, bin = 'restic', { repo, secret } = {}) {
    this.bin = bin;
    this.repo = repo ?? join(keep, 'repo');
    this.secret = secret;
    this.password = join(keep, 'password');
    this.cache = join(keep, 'cache');
  }

  // `--` ends the flags: whatever follows is a snapshot or a path, never an option.
  args(command, flags = [], positionals = []) {
    return [
      command,
      '--repo',
      this.repo,
      ...(this.secret ? [] : ['--password-file', this.password]),
      '--cache-dir',
      this.cache,
      ...flags,
      '--',
      ...positionals,
    ];
  }

  // execFile runs restic itself, with no shell between: a file name is only ever an argument.
  run(command, flags, positionals, { cwd, ok = [0] } = {}) {
    const args = this.args(command, flags, positionals);
    trace('restic %s (%d arguments)', command, args.length);
    return new Promise((resolve, reject) => {
      execFile(
        this.bin,
        args,
        { cwd, env: environment(this.secret), maxBuffer: OUTPUT_LIMIT, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (error?.code === 'ENOENT' && !cwd) return reject(new Error(`restic isn't installed. ${INSTALL}`));
          const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
          if (!ok.includes(code)) return reject(new ResticFailed(command, code, stderr || String(error)));
          if (code) trace('restic %s exited %d, taken as done: %s', command, code, stderr.trim());
          resolve(stdout);
        },
      );
    });
  }

  async check() {
    const version = await new Promise((resolve, reject) =>
      execFile(this.bin, ['version'], { env: environment() }, (error, out) =>
        error?.code === 'ENOENT'
          ? reject(new Error(`restic isn't installed. ${INSTALL}`))
          : error
            ? reject(error)
            : resolve(out.trim()),
      ),
    );
    const help = await new Promise((resolve) =>
      execFile(this.bin, ['backup', '--help'], { env: environment() }, (_e, out) => resolve(out)),
    );
    if (!help.includes('--skip-if-unchanged'))
      throw new Error(`This restic is too old (${version}). Shoebox needs restic 0.17 or later.`);
    trace('using %s', version);
    return version;
  }

  init() {
    return this.run('init', ['--json']);
  }

  // Exit 3 means a file could not be read: restic still saved a snapshot, and the caller checks what it holds.
  async backup(folder, excludes) {
    const flags = ['--json', '--host', 'shoebox', '--tag', 'shoebox', '--skip-if-unchanged', '--retry-lock', '1m'];
    let out;
    try {
      out = await this.run('backup', [...flags, ...excludes.map((p) => `--exclude=${p}`)], ['.'], {
        cwd: folder,
        ok: [0, 3],
      });
    } catch (error) {
      // restic refuses an empty snapshot; the last one stands, and the page finds deletes by looking at the folder.
      if (error instanceof ResticFailed && error.message.includes('snapshot is empty')) {
        trace('the folder holds nothing to keep; restic saves no empty snapshot');
        return null;
      }
      throw error;
    }
    const summary = lines(out).find((line) => line.message_type === 'summary');
    if (!summary) throw new Error('restic backup gave no summary.');
    return summary.snapshot_id ?? null;
  }

  async snapshots() {
    return JSON.parse(await this.run('snapshots', ['--json', '--no-lock', '--tag', 'shoebox']));
  }

  async diff(from, to) {
    const out = await this.run('diff', ['--json', '--no-lock'], [from, to]);
    return lines(out).filter((line) => line.message_type === 'change');
  }

  async ls(id) {
    const out = await this.run('ls', ['--json', '--no-lock'], [id]);
    return lines(out).filter((line) => line.message_type === 'node');
  }

  // Readers take no lock: a reader killed mid-pipe leaves a lock that blocks forget's prune.
  dump(id, path) {
    const args = this.args('dump', ['--no-lock'], [id, path]);
    trace('restic dump (%d arguments)', args.length);
    return spawn(this.bin, args, { env: environment(this.secret), stdio: ['ignore', 'pipe', 'pipe'] });
  }

  // Only locks whose process is gone are removed; a live reader's or writer's stays.
  unlock() {
    return this.run('unlock');
  }

  rewrite(path) {
    return this.run('rewrite', [
      '--forget',
      '--retry-lock',
      '10m',
      `--exclude=${literal(path)}`,
    ]);
  }

  prune() {
    return this.run('prune', ['--retry-lock', '10m']);
  }
}
