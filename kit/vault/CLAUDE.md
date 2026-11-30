# Vault Rules — organised by project

This vault was created by the Senka installer. It is YOURS: edit, add, rename freely.
The installer only ever creates files that are missing; it never overwrites one.

## Layout

```
Home.md                 entry point: list of your projects
Inbox/                  quick capture, no organising
Projects/<Name>/
  <Name>.md             project map — the starting point for that project
  Decisions/            one note per decision   (Templates/Odluka)
  Incidents/            one note per incident   (Templates/Incident)
Daily/                  YYYY-MM-DD.md, append-only journal
Templates/              Daily, Projekat, Odluka, Incident
Archive/                finished projects, retired material
```

## Where a piece of information goes

| It is… | It goes to |
|---|---|
| what happened today | `Daily/` — short entry (3–10 lines) that LINKS to the notes below |
| a lesson, gotcha, how a subsystem works | Claude Code memory (`~/.claude/projects/<repo>/memory`) |
| a decision someone must find later | `Projects/<X>/Decisions/<the decision as a sentence>.md` |
| something that broke (cause, fix, proof) | `Projects/<X>/Incidents/YYYY-MM-DD <symptom>.md` |
| the current state of a project | its map `Projects/<X>/<X>.md` — keep "Trenutno stanje" and "Otvoreno" true |
| a raw idea | `Inbox/` |

The Daily note is never the ONLY place something is recorded.

## How Senka uses this vault

- Every Senka turn reads the map of the repository it works in, plus the NAMES in its
  `Decisions/` and `Incidents/`.
- The only link between a repository and its project is the map's `repo:` line — the absolute
  path of the repository's main checkout. A map without a correct `repo:` line is invisible.
- The first time Senka logs work in a repository that has no map, it creates
  `Projects/<repo name>/` with a map whose `repo:` line is already filled in. Rename the folder
  and the map together if you want a nicer name; keep the `repo:` line.
- Senka writes the journal itself (the `journal` tool). A model is never allowed to write here
  directly.
- Senka also keeps the map's "Trenutno stanje" (a dated line on top) and "Otvoreno" (items added
  as `- [ ]`, resolved ones struck through as `- [x] ~~…~~`). It never deletes a line.
- Keep maps small: Senka reads at most 8 KB of a map.

## Properties (frontmatter)

Flat keys only. Controlled values:
- `tip`: `projekat` | `odluka` | `incident`
- `status`: projekat `aktivan|pauziran|završen` · odluka `predložena|prihvaćena|zamenjena` · incident `otvoren|zatvoren`
- `projekat`: a link, `"[[Ime projekta]]"`
- `datum`: `YYYY-MM-DD`

## Conventions

- Notes in Serbian (latinica), technical terms in English.
- `[[wikilinks]]` by note name. A decision's title states the decision ("Naplata ide PRE posla",
  not "Naplata").
- Dates in names only for Daily and Incidents.

## What an agent must never do

- Delete notes (move to `Archive/` instead) without you saying so.
- Overwrite a note that exists — a new note with the same name gets " (2)".
