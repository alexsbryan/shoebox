#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createInterface } from 'node:readline/promises';
import { realpath } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Box, forget, holdKeep, makePreview, openKeep } from './box.mjs';
import { AWAY_RETRY, HOUR, backupOnce, isFolder, openBackupKeep, restoreBackup, svrngsAsk } from './friend.mjs';
import { LOOPBACK, serveShoebox } from './server.mjs';
import { SPACE_PORT, parseSize, serveSpace, sizeWords } from './space.mjs';

const PORT = 4410;
const clock = (at = new Date()) => at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const megabytes = (bytes) =>
  bytes < 1024 ** 2 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

const USAGE = `Shoebox backs up your computer to a friend's.

  node shoebox.mjs space --space <folder> [--size 200GB] [--port ${SPACE_PORT}]
  node shoebox.mjs backup <folder>... --to <friend> [--group <group>] [--once]
  node shoebox.mjs restore --code <backup code> --from <friend> [--to <new folder>] [--snapshot latest]

--size caps what friends can store in a space, in MB, GB or TB. Without it, there is no limit.

It also keeps every version of a group's folder, and lends a page to browse them:

  node shoebox.mjs --folder ~/svrngs/<group> --keep ~/shoebox-<group> [--port ${PORT}]
  node shoebox.mjs --preview
  node shoebox.mjs forget --keep ~/shoebox-<group> <path in the folder>`;

async function ask(question) {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await lines.question(question)).trim();
  } finally {
    lines.close();
  }
}

async function runForget(values, positionals) {
  if (positionals.length !== 1 || !values.keep) throw new Error(`Name the --keep folder and one path.\n\n${USAGE}`);
  const done = await forget({
    keep: values.keep,
    path: positionals[0],
    say: (words) => console.log(words),
    confirm: async ({ path, versions, files }) => {
      const what = files > 1 ? `${files} files under ${path}` : path;
      console.log(`This removes ${what} from the history for good: ${versions} saved versions.`);
      console.log('Nobody can get them back from this computer afterward. The folder itself is not changed.');
      const answer = await ask('Type yes to forget it: ');
      if (answer === 'yes') return true;
      console.log('Nothing was forgotten.');
      return false;
    },
  });
  if (!done) return;
  console.log(`Forgot ${done.path}. The history went from ${megabytes(done.before)} to ${megabytes(done.after)}.`);
  if (done.still)
    console.log(
      `${done.path} is still in the folder, so Shoebox keeps it as it is now. ` +
        'To be rid of it, delete it from the folder too, then forget it again.',
    );
}

async function runBox(values) {
  const port = portOf(values, PORT);
  let box;
  let previewBase;
  let release = async () => {};
  if (values.preview) {
    if (values.folder || values.keep) throw new Error('A preview makes its own example folder. Leave out --folder and --keep.');
    console.log('Making an example folder with a few versions…');
    ({ box, base: previewBase } = await makePreview());
  } else {
    const opened = await openKeep({ folder: values.folder, keep: values.keep });
    release = await holdKeep(opened.keep);
    if (opened.created)
      console.log(
        `The history's password is in ${opened.password}. Without it nobody can read the history, ` +
          'this computer included. Keep a copy somewhere safe, such as a password manager.',
      );
    box = new Box(opened);
  }
  const server = await serveShoebox({ box, port, preview: Boolean(values.preview) }).catch((error) => {
    void release();
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error(`Port ${port} is taken. Is Shoebox running already? Choose another with --port.`);
  });
  await box.start();
  const at = `http://${LOOPBACK}:${server.address().port}/`;
  if (values.preview) console.log(`Shoebox preview: ${at} (example folder in ${previewBase})`);
  else {
    console.log(`Shoebox is keeping every version of ${box.folder} in ${box.keep}.`);
    console.log(`Lend its page to the group from another terminal:`);
    console.log(`  svrngs share ${server.address().port} --program shoebox --group ${basename(box.folder)}`);
  }
  const stop = async () => {
    server.close();
    await box.close();
    await release();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

function portOf(values, fallback) {
  const port = values.port === undefined ? fallback : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Give --port as a number, such as ${fallback}.`);
  return port;
}

async function runSpace(values) {
  const size = parseSize(values.size);
  const server = await serveSpace({ space: values.space, port: portOf(values, SPACE_PORT), size }).catch((error) => {
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error(`Port ${values.port ?? SPACE_PORT} is taken. Is a space running already? Choose another with --port.`);
  });
  const port = server.address().port;
  console.log(`Shoebox is lending space in ${server.root}. Friends' backups are kept there, encrypted.`);
  if (size === undefined) console.log('Lending with no limit. Set one with --size, such as --size 200GB.');
  else console.log(`Lending up to ${sizeWords(size)}.`);
  console.log('Lend it to your group from another terminal:');
  console.log(`  svrngs share ${port} --program shoebox-space --group <group>`);
  console.log(`See how much it holds at http://${LOOPBACK}:${port}/ (only you can).`);
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

async function runBackup(values, positionals) {
  if (!values.to || !positionals.length) throw new Error(`Name the folders and the friend.\n\n${USAGE}`);
  const folders = [];
  for (const folder of positionals) {
    if (!(await isFolder(folder))) throw new Error(`${folder} isn't a folder.`);
    folders.push(await realpath(folder));
  }
  const keep = await openBackupKeep({ keep: values.keep, friend: values.to, folders });
  const ask = svrngsAsk();
  const showCode = (code) => {
    console.log(`\nYour backup code:\n\n  ${code}\n`);
    console.log('Save it somewhere safe, such as your password manager, or write it down. It is the only way to');
    console.log(`open this backup: without it, nobody can get your files back, ${values.to} included.`);
    console.log(`This computer keeps a copy in ${keep}, which is lost with this computer.\n`);
  };
  for (;;) {
    const ran = await backupOnce({ ask, friend: values.to, group: values.group, folders, keep, onCode: showCode }).catch(
      (error) => ({ is: 'failed', words: error.message }),
    );
    const ok = ran.is === 'done' || ran.is === 'unchanged';
    if (values.once) {
      console.log(`${clock()}  ${ran.words}`);
      process.exitCode = ok ? 0 : 1;
      return;
    }
    const next = new Date(Date.now() + (ran.is === 'away' ? AWAY_RETRY : HOUR));
    console.log(`${clock()}  ${ran.words} Next try at ${clock(next)}.`);
    await new Promise((wake) => setTimeout(wake, next - Date.now()));
  }
}

async function runRestore(values) {
  if (!values.code || !values.from) throw new Error(`Give the backup code and the friend who holds it.\n\n${USAGE}`);
  const done = await restoreBackup({
    ask: svrngsAsk(),
    code: values.code,
    friend: values.from,
    group: values.group,
    to: values.to,
    snapshot: values.snapshot,
  });
  console.log(done.words);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        folder: { type: 'string' },
        keep: { type: 'string' },
        port: { type: 'string' },
        preview: { type: 'boolean' },
        help: { type: 'boolean' },
        space: { type: 'string' },
        size: { type: 'string' },
        to: { type: 'string' },
        from: { type: 'string' },
        group: { type: 'string' },
        code: { type: 'string' },
        snapshot: { type: 'string' },
        once: { type: 'boolean' },
      },
    });
    if (values.help) console.log(USAGE);
    else if (positionals[0] === 'forget') await runForget(values, positionals.slice(1));
    else if (positionals[0] === 'space') await runSpace(values);
    else if (positionals[0] === 'backup') await runBackup(values, positionals.slice(1));
    else if (positionals[0] === 'restore') await runRestore(values);
    else if (positionals.length) throw new Error(`Shoebox doesn't know "${positionals[0]}".\n\n${USAGE}`);
    else await runBox(values);
  } catch (error) {
    console.error(`Shoebox: ${error.message}`);
    process.exitCode = 1;
  }
}
