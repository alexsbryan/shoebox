# Shoebox

Every version of your group's shared folder, from any browser, phones too.

Cloud drives keep your old versions for a month or so, then quietly throw
them away. Shoebox is a box your group keeps under the bed: nothing in it
is ever thrown out, and it lives on a computer one of you owns.

Shoebox is an app for [svrngs](https://github.com/alexsbryan/svrngs), which
lets a small group share a folder and the programs on their own computers,
with no accounts and no company in the middle. One person in the group runs
Shoebox. Everyone else opens it from the group's page and can:

- browse the folder and download any file;
- see every earlier version of a file, and download or put back any of them;
- bring back a deleted file;
- add a file from their phone.

Every put-back can be undone.

## What you need

- A Mac or Linux computer that's in a svrngs group and stays on.
- [Node.js](https://nodejs.org) 24 or later.
- [restic](https://restic.net), which keeps the versions. Most package
  managers have it: `brew install restic`, `sudo apt install restic`, and
  so on.

Then download Shoebox:

```sh
git clone https://github.com/alexsbryan/shoebox.git
cd shoebox
```

To try it on your own first, with an example folder:

```sh
node shoebox.mjs --preview
```

Then open the address it prints.

## Share it with your group

Your group's folder is `~/svrngs/<group name>`. Point Shoebox at it, and
give it a folder somewhere else to keep the history in:

```sh
node shoebox.mjs --folder ~/svrngs/Bookclub --keep ~/shoebox-Bookclub
```

The first time, it tells you where the history's password is. Save a copy
somewhere safe, like your password manager. Without it, nobody can read the
history, you included.

Leave that running. In a second terminal window:

```sh
svrngs share 4410 --program shoebox --group Bookclub
```

Everyone in Bookclub can now open **shoebox** from the group's page. While
your computer is off or asleep, the page is closed.

## Forget something for good

If someone saved a password in the folder by mistake, you can erase it from
the history. Only the person running Shoebox can do this, from their own
computer:

```sh
node shoebox.mjs forget --keep ~/shoebox-Bookclub "notes/passwords.txt"
```

It asks you to type `yes` first.

## Back up to a friend

Shoebox can also back up your own folders to a friend's computer in your
group. They lend some disk space; you back up to it. Only you can read
what's in it, and nothing on your computer, you or a virus, can delete it
through svrngs.

**Your friend** picks a folder for it and runs:

```sh
node shoebox.mjs space --space ~/shoebox-space
```

and leaves it running. In a second terminal window:

```sh
svrngs share 4411 --program shoebox-space --group Bookclub
```

Only they can see how much it holds, at `http://127.0.0.1:4411/`.

**You** name your folders and the friend:

```sh
node shoebox.mjs backup ~/Documents ~/Pictures --to Bea
```

The first time, it prints your **backup code**, one line starting
`shoebox1-`. Save it somewhere safe, like your password manager or on
paper. It's the only way to open your backup: lose it, and nobody can get
your files back, your friend included. After that it backs up every hour
while it runs, and says how each one went. `--once` backs up once and
stops.

If your friend's computer is off, Shoebox says so and tries again in ten
minutes.

## Get your files back

On any computer in the group, even a new one, with only the code:

```sh
node shoebox.mjs restore --code shoebox1-… --from Bea
```

Your files come back into a new folder, `shoebox-restore-<date>`, under
their full path. Shoebox never writes over a folder that's there. Use
`--to` to choose another new folder.

## Good to know

- **The history is on one computer.** If its disk dies, the history goes
  with it. The folder itself is still on everyone's computer.
- **It saves versions only while it's running.** If a file changes twice
  while your computer is off, only the second version is kept.
- **It doesn't know who changed a file in the folder,** only who used the
  page. Each put-back, restore and added file is logged in `writes.log`,
  with the person's name.
- **Files open as downloads.** A web page saved in the folder never runs
  inside Shoebox.
- **It skips clutter** such as `.DS_Store`, Office lock files, editor swap
  files and unfinished downloads.
- **A backup at a friend's only grows.** Nothing in it can be deleted
  through svrngs, so old versions are never thinned out. Ask before you
  send a friend a lot.
- **Your friend can see how much you store, never what.** Each backup is
  encrypted with its code.

## How it works

Shoebox watches the folder. Once it has been quiet for 10 seconds, Shoebox
saves a snapshot with restic, and it checks again every 10 minutes anyway.
The history is an encrypted restic repository in your `--keep` folder.
Anything added or put back from the page is written under a temporary name
first and then moved into place, so svrngs never sends anyone a
half-written file. Before Shoebox replaces a file, it makes sure the
current copy is already saved.

A friend's space is a restic repository per backup, reached through
svrngs. The backup code names its folder and holds its password. Every file
restic sends is named by the hash of its bytes; the space checks that, keeps
each file once, never replaces or deletes one (except restic's locks), and
writes it under a temporary name first, so a cut upload leaves nothing.

`node --test 'test/*.test.mjs'` runs the tests against real restic. They
take a couple of minutes.

AGPL-3.0-or-later.
