#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createInterface } from 'node:readline/promises';
import { basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Door, forget, holdKeep, makePreview, openKeep } from './door.mjs';
import { LOOPBACK, serveFrontDoor } from './server.mjs';

const PORT = 4410;
const megabytes = (bytes) =>
  bytes < 1024 ** 2 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

const USAGE = `Front Door keeps every version of a group's folder and lends a page to browse them.

  node frontdoor.mjs --folder ~/svrngs/<group> --keep ~/frontdoor-<group> [--port ${PORT}]
  node frontdoor.mjs --preview
  node frontdoor.mjs forget --keep ~/frontdoor-<group> <path in the folder>`;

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
      `${done.path} is still in the folder, so Front Door keeps it as it is now. ` +
        'To be rid of it, delete it from the folder too, then forget it again.',
    );
}

async function runDoor(values) {
  const port = values.port === undefined ? PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Give --port as a number, such as 4410.');
  let door;
  let previewBase;
  let release = async () => {};
  if (values.preview) {
    if (values.folder || values.keep) throw new Error('A preview makes its own example folder. Leave out --folder and --keep.');
    console.log('Making an example folder with a few versions…');
    ({ door, base: previewBase } = await makePreview());
  } else {
    const opened = await openKeep({ folder: values.folder, keep: values.keep });
    release = await holdKeep(opened.keep);
    if (opened.created)
      console.log(
        `The history's password is in ${opened.password}. Without it nobody can read the history, ` +
          'this computer included. Keep a copy somewhere safe, such as a password manager.',
      );
    door = new Door(opened);
  }
  const server = await serveFrontDoor({ door, port, preview: Boolean(values.preview) }).catch((error) => {
    void release();
    if (error.code !== 'EADDRINUSE') throw error;
    throw new Error(`Port ${port} is taken. Is Front Door running already? Choose another with --port.`);
  });
  await door.start();
  const at = `http://${LOOPBACK}:${server.address().port}/`;
  if (values.preview) console.log(`Front Door preview: ${at} (example folder in ${previewBase})`);
  else {
    console.log(`Front Door is keeping every version of ${door.folder} in ${door.keep}.`);
    console.log(`Lend its page to the group from another terminal:`);
    console.log(`  svrngs share ${server.address().port} --program frontdoor --group ${basename(door.folder)}`);
  }
  const stop = async () => {
    server.close();
    await door.close();
    await release();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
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
      },
    });
    if (values.help) console.log(USAGE);
    else if (positionals[0] === 'forget') await runForget(values, positionals.slice(1));
    else if (positionals.length) throw new Error(`Front Door doesn't know "${positionals[0]}".\n\n${USAGE}`);
    else await runDoor(values);
  } catch (error) {
    console.error(`Front Door: ${error.message}`);
    process.exitCode = 1;
  }
}
