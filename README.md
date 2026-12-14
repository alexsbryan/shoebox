# Shoebox

Every version of your group's shared folder, from any browser, phones too.
One person runs Shoebox beside svrngs: it keeps every version of the
folder on their computer, and lends the group a page to browse the folder,
download any version of a file, put an old one back, bring back a deleted
file, and add a file.

A box the group keeps under the bed: nothing in it is ever thrown out, and
it's on computers you own.

- **Shape:** lent. One computer runs Shoebox and keeps the history.
- **Run it:** [below](#run-it), with Node 24 or later and restic.
- **How it works:** [below](#how-it-works).
- **Change it:** `UPLOAD_LIMIT`, `QUIET` and `SWEEP` at the top of
  `box.mjs`; the words on the page are in `index.html` and `index.js`.

## Run it

Shoebox uses restic to keep the versions. Install it first:
`brew install restic` on a Mac, `sudo dnf install restic` on Fedora,
`sudo pacman -S restic` on Arch.

To try it without a group, run:

```sh
node shoebox.mjs --preview
```

Open the address it prints (`http://127.0.0.1:4410/`). The preview makes a
throwaway folder with a few files, a few versions and a deleted file.

### Lend it to your group

Your group's folder is `~/svrngs/<group>`. Keep the history somewhere
outside it, one `--keep` folder per group:

```sh
node shoebox.mjs --folder ~/svrngs/Hackathon --keep ~/shoebox-Hackathon
```

The first time, it says where the history's password is. Keep a copy
somewhere safe, such as a password manager: without it, nobody can read the
history, this computer included.

Leave it running, and lend the page from a second terminal:

```sh
svrngs share 4410 --program shoebox --group Hackathon
```

Everyone in the group then opens **shoebox** from the group's page. Keep
this computer awake: while it's off or asleep, nobody can open the page, and
changes made meanwhile are kept only as they are when it's back.
`svrngs unshare shoebox` closes the page; the history stays in `--keep`.

### Forget a file for good

Some things shouldn't be kept, such as a password someone saved by
mistake. From this computer's terminal only:

```sh
node shoebox.mjs forget --keep ~/shoebox-Hackathon "notes/passwords.txt"
```

It says how many versions it will remove and asks you to type `yes`. Then
every saved version of that path, or of everything under it if it's a
folder, is gone from the history and its space is freed. The page has no
way to do this. If the file is still in the folder, Shoebox keeps it as
it is now; delete it from the folder too (that deletes it for everyone),
then forget it again.

## How it works

- `shoebox.mjs` starts it. `box.mjs` takes the snapshots and makes the
  changes; `server.mjs` is the page's server; `index.html`, `index.js` and
  `style.css` are the page.
- **Snapshots.** The history is a restic repository in `--keep`, with its
  password in a file only you can read. Shoebox watches the folder and
  takes a snapshot once it has been quiet for 10 seconds (at most 2 minutes
  after the first change), and checks again every 10 minutes. A snapshot
  is skipped when nothing changed. Every version is kept; nothing is
  thinned.
- **Versions.** After each snapshot, Shoebox asks restic what changed
  and notes it in `index.json` in `--keep`, so a file's versions are its
  different contents, not one row per snapshot. If that file is lost, it is
  built again from the repository, which takes about a second per snapshot.
- **The page.** svrngs decides who reaches it and says who is asking.
  Shoebox listens on this computer only. Programs on this computer can
  connect to it too, so this relies on trusting the computer.
- **Changes from the page.** A put-back, a restore or an added file is
  written under a temporary name in the folder, then renamed into place, so
  svrngs never sends a half-written file. Before it replaces a file, Front
  Box makes sure the file as it is now is in a snapshot, so every put-back
  can be undone. Each change is logged in `writes.log` in `--keep` with who
  asked, when, the path and the version it came from.

`node --test 'test/*.test.mjs'` runs its laws against real restic in
temporary folders (about two minutes).

## The rules it keeps

Each rule has a test that fails without it.

1. Every file it reads or writes is inside the group's folder. `..`,
   absolute paths and links that lead out are refused.
2. Files from the folder are only ever sent as downloads, so a web page
   saved in the folder never runs on Shoebox's page.
3. Every change needs a header that only Shoebox's own page sends.
4. A change is written under a temporary name, then renamed into place.
5. Before a change replaces a file, the file as it was is in a snapshot.
6. Each change is logged with who asked, when, the path and the version.
7. restic is run directly, never through a shell, with `--` before paths.
8. It refuses a `--keep` inside the folder, which would reach everyone.
9. The page never offers forget, and never shows the password, the
   repository, or anything outside the folder.
10. Leftovers are not kept: `.DS_Store`, Office's `~$` lock files, vim swap
    files, unfinished `.part` and `.crdownload` downloads, and Shoebox's
    own temporary files. svrngs's `(conflict …)` copies are kept.

## What it does not do

- **Keep copies on friends' computers.** The history is on this computer
  only. If its disk fails, the history goes with it; the folder itself is
  still on everyone's computers.
- **See changes while this computer is off.** If a file changes twice while
  this computer is off, only the second version reaches it.
- **Say who made each change in the folder.** A version says when it was
  saved, not who saved it. Only changes made through the page are logged
  with a name.
- **Thin old versions.** Every version is kept. A group that wants fewer
  can run `restic forget` with a keep policy on the repository by hand.
- **Snapshot an empty folder.** restic saves no empty snapshot. If everyone
  empties the folder, the last snapshot stands, and the page lists every
  file under **Deleted files**.
