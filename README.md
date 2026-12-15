# Shoebox

Back up your computer to a friend's.

Cloud backup is renting space from a company. Shoebox backs up to a
friend's computer instead, and you keep the only key. Your friend can't
read what you send, and nothing on your computer can delete it: not you by
mistake, and not a virus.

Shoebox is an app for [svrngs](https://github.com/alexsbryan/svrngs), which
lets a small group share programs on their own computers, with no accounts
and no company in the middle.

## What you need

- A friend in your svrngs group with some disk to spare.
- On both computers (Mac or Linux): [Node.js](https://nodejs.org) 24 or
  later, and [restic](https://restic.net) (`brew install restic`,
  `sudo apt install restic`, and so on).

```sh
git clone https://github.com/alexsbryan/shoebox.git
cd shoebox
```

## Your friend lends space

```sh
node shoebox.mjs space --space ~/shoebox-space
```

To lend only so much, add `--size 200GB`; without it, there is no limit.

Then, in a second terminal window:

```sh
svrngs share 4411 --program shoebox-space --group Bookclub
```

svrngs lends exactly the command you started, so after changing `--size`,
run that share line again. To keep the space running after a restart, put
`svrngs keep 4411 --` in front of the first command.

## You back up

```sh
node shoebox.mjs backup ~/Documents ~/Pictures --to Bea
```

The first time, it prints your **backup code**. Save it in your password
manager or on paper. It's the only key: lose it, and nobody can open your
backup, Bea included.

After that, Shoebox backs up every hour while it runs. If Bea's computer is
off, it says so and tries again later.

## Your laptop dies

On any computer in the group:

```sh
node shoebox.mjs restore --code shoebox1-… --from Bea
```

Your files come back into a new folder, under their full path. Shoebox
never writes over anything.

## Good to know

- **Bea sees how much you store, never what.**
- **A backup only grows.** Nothing in it can be deleted through svrngs.
  When Bea's space is full, Shoebox says so and tries again in an hour.
- **A cut-off upload leaves nothing.** The next run sends it again.

## How it works

Your backup is an encrypted restic repository on Bea's computer, reached
through svrngs. The code names it and holds its password. Bea's side keeps
each file restic sends once, checks that the file's name matches its
contents, and never replaces or deletes one.

Shoebox can also keep every version of a svrngs group's shared folder, and
lend a page to browse and restore them; `node shoebox.mjs --help` shows how.

`node --test 'test/*.test.mjs'` runs the tests against real restic.

AGPL-3.0-or-later.
