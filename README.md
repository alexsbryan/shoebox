# Shoebox

Every version of your group's shared folder, from any browser, phones too.

Dropbox keeps your old versions for 30 days. Shoebox is a box the group
keeps under the bed: nothing in it is ever thrown out, and it lives on a
computer you own.

It's an app for [svrngs](https://github.com/alexsbryan/svrngs). One person
in the group runs it. Everyone else opens it from the group's page and can:

- browse the folder and download any file;
- see every earlier version of a file, and download or put back any of them;
- bring back a deleted file;
- add a file from their phone.

Every put-back can be undone.

## Run it

You need [svrngs](https://github.com/alexsbryan/svrngs), Node 24 or later,
and restic: `brew install restic` on a Mac, `sudo dnf install restic` on
Fedora, `sudo pacman -S restic` on Arch.

Try it without a group:

```sh
node shoebox.mjs --preview
```

Then open the address it prints.

## Lend it to your group

Point it at your group's folder, and give it a place outside that folder to
keep the history:

```sh
node shoebox.mjs --folder ~/svrngs/Hackathon --keep ~/shoebox-Hackathon
```

The first time, it tells you where the history's password is. Save a copy
somewhere safe: without it, nobody can read the history, you included.

Leave it running. In a second terminal:

```sh
svrngs share 4410 --program shoebox --group Hackathon
```

Everyone in Hackathon now opens **shoebox** from the group's page. Keep this
computer awake: while it's off, nobody can open the page.

## Forget something for good

If someone saved a password by mistake, remove it from the history, from
this computer only:

```sh
node shoebox.mjs forget --keep ~/shoebox-Hackathon "notes/passwords.txt"
```

It asks you to type `yes`. The page can't do this.

## Good to know

- **The history lives on one computer.** If that disk dies, the history goes
  with it. The folder itself is still on everyone's computer.
- **It sees changes only while it's running.** If a file changes twice while
  this computer is off, only the second version is kept.
- **It doesn't know who changed a file in the folder,** only who used the
  page. Each put-back, restore and added file is logged in `writes.log` with
  the person's name.
- **Files from the folder are always downloads.** A web page saved in the
  folder never runs inside Shoebox.
- **It skips clutter:** `.DS_Store`, Office lock files, editor swap files
  and unfinished downloads.

## How it works

Shoebox watches the folder. After 10 quiet seconds it takes a restic
snapshot, and it checks again every 10 minutes. The history is an encrypted
restic repository in your `--keep` folder. A change from the page is
written under a temporary name and then renamed into place, so svrngs never
sends a half-written file. Before Shoebox replaces a file, it makes sure the
current copy is already saved.

`node --test 'test/*.test.mjs'` runs the tests against real restic. They
take about two minutes.

AGPL-3.0-or-later.
