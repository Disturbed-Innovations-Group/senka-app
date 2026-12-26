# Senka -- repo facts

Read by every session in this repository (Claude Code and Senka alike). Short on
purpose: the WHY lives in the code comments and the vault.

## Branches

| Branch | What it is |
|---|---|
| `development` | integration branch -- every session's work is merged here (merge button, `submit_merge`) |
| `main` | production branch -- what the live Senka runs (`senka-wt/live`, detached at `main`) and what GitHub's `origin/main` holds |

## Delivery words (owner, 2026-11-15)

- **"commit merge" ends in `development`.** It never moves `main`, GitHub's `origin/main`
  or the live Senka; only `ship it` does (submit_merge targets development only, policy.ts).
- **"in development"** = merged into `development`, proof green, and the preview pill
  shows it. Until all of that is measured, say what is missing instead.
- **A fix to the delivery machinery itself** (merge queue, ship route, planner bridge)
  may go to `main` without a new `ship it` only when it is the one way to finish work the
  owner already sent, and only with a green proof in every repository it touches, a review
  by a model of another vendor, and a note to the owner afterwards (report + `journal`).

## `ship it` in this repository (owner's definition, 2026-10-11)

**`ship it` = poravnaj `development` sa `main`-om i pošalji na GitHub.** Nothing
else: there are no migrations, no edge functions and no Netlify site here.

1. The Ship it pill lists the branches waiting in `development` (by merge commit);
   the owner ticks them. Ticking everything promotes `development`'s own tip.
2. Each ticked branch is merged into `main` through Senka's merge queue (mq.ps1),
   from a `ship/<branch>-<sha>` ref at the tip `development` integrated.
3. When the merge lands, `main` and `development` are pushed to `origin`
   (never forced) -- `src/daemon.ts` `pushShipped`; then the public copy
   (senka-app) is published from the same `main` (see "Public copy").
4. The live folder follows `main` and Senka restarts onto it when nothing runs.

A rejected push is written on the merge job and in the daemon log; it is not retried.

## Public copy (owner, 2026-11-29)

Senka is developed here, in a private repository; what people install is to come
from a second, PUBLIC one that holds a snapshot of `main` -- one commit per
release, never this history. `src/public-copy.ts` makes the snapshot (without
`PUBLIC_EXCLUDE`: working material and the owner's server side), reads every
file of it for secrets, and with `--push <address>` puts it on top of the public
`main`, so an installed copy updates by a plain fast-forward with no sign-in.

- **Publishing is the owner's word, every time it would show something new.** A
  secret refuses the snapshot. A personal detail or an address the public
  repository does not show yet stops the push until `--accept-listed`, which a
  session passes only after the owner said he looked at the list.
- The public repository is `Disturbed-Innovations-Group/senka-app` (made
  2026-11-29, empty until the first publication); `Senka-Setup.*` and
  `scripts/install.*` clone it with no GitHub sign-in. A copy cloned earlier
  from this private repository keeps its origin (the histories are unrelated).
- Ship it publishes it (2026-11-30): after `main` is pushed to the private
  origin, `daemon.ts` `publishPublicCopy` runs `public-copy.ts --push` to the
  address in `config/public-copy.json` (that file never goes public, so a
  colleague's ship it does not publish). Never `--accept-listed` by itself: a
  new personal detail, a secret or a refused push fails the ship, said on the
  job and sent to the owner, and the ship is not called succeeded.
- The license is `LICENSE`: source-available, personal use, not open source.
- The team's servers are for the owner's team. An account on no team works
  locally (`Cloud.isMember`, `src/local-mode.test.ts`), and the cloud refuses it
  (`cloud/supabase/migrations/20261129120000_team_only.sql` -- run on the hosted
  project on the owner's word only, see `docs/TIM.md`).

## TIM or KREATOR -- every part has a place (owner, 2026-12-22)

Every part of Senka is either TIM (made for the people who use Senka) or
KREATOR (made for whoever maintains it): `config/systems.json`, checked by
`src/systems.test.ts` on every change and in the merge queue.

- A new file, state name, cloud table, `/api/` prefix or Settings tab gets its
  system in the SAME change. When the task does not say TIM or KREATOR, ask
  the owner; never pick one to make the check green.
- A KREATOR file that goes into the public copy is listed in `izuzeci` only on
  the owner's word; otherwise it goes in `PUBLIC_EXCLUDE`.
- Only the owner moves a system or a record between TIM and KREATOR. Moving a
  whole system takes effect at the next `ship it`.

## Senka Setup downloads stay current (owner's rule, 2026-12-15)

Senka is downloaded from stvorio.com (`/senka`, the menu item "Senka", and the
Senka section on the home page). Every button there points at ONE permanent
address per platform -- the release `setup` of the public `senka-app`:
`.../releases/download/setup/Senka-Setup.exe` and `.../Senka-Setup.dmg`, file
names without a version (Stvorio `src/lib/senka-download.ts`).

- The installers are rebuilt only when something that goes into them changed
  (owner, 2026-12-26, replacing "every version"): ship it publishes the public
  copy, and `.github/workflows/senka-setup.yml` there compares
  `INSTALLER_INPUTS` (`src/installer-proof.ts`) with the last confirmed pair.
  Unchanged: that pair is confirmed for the new commit. Changed: it builds the
  exe (Windows) and the dmg (macOS runner, three tries) and replaces them on
  that release. They download the newest Senka themselves, and the site never
  changes for a new version. A new file the build reads goes on that list.
- A ship whose public copy is NOT published (a secret, a new personal detail)
  leaves the installers on the old version: that is a failed delivery, said to
  the owner, never a success.
- Renaming a file, the release or the repository moves the workflow and
  `senka-download.ts` together, and both download links are measured live
  (HTTP 200, expected size, no sign-in) before the site goes out.
- Neither installer is signed (owner, 2026-12-15): the page and the install
  docs say how to pass the Windows and Mac warnings.

## Saved files -- one place (owner's rule, 2026-11-16)

Everything a session keeps for the owner -- downloads, generated images and
videos, renders, exports, documents, models -- goes in

    <senka>/downloads/<YYYY-MM-DD>/<session-title>-<id8>/

day first, then one folder per session that saved something on that day
(`src/downloads.ts`; the worker is told the exact folder every step and
`policy.ts` lets writes land there). Never `%TEMP%`, `.scratch/` or a repo
folder. **A place the owner names wins.** Not covered: code changes (the work
folder), throwaway scripts, caches, locks and CLI homes (the temp folder),
and Senka's own state (`state/`, e.g. chat attachments). `downloads/` is
gitignored; the live Senka resolves it through its `state` junction, so it is
the main checkout's `downloads/`.

## Visual work is not done until it is SEEN (owner's rule, 2026-12-02)

A 3D scene, images, video or how a screen looks: every such job ends with its
pictures as thumbnails under the answer AND one page (`publish_page` with
`gallery`, the same id again for the same job). `src/visual-proof.ts` checks it
at `done` -- each picture newer than the last save, opened, on the page -- sends
it back twice with the exact list, then the run ends as not finished; the
reviewer cannot pass it either (`supervisor.ts` `displayFix`). Work nobody can
see is asked for nothing. The one rule text every worker reads is
`answerShapeInstruction` (agent-loop.ts).

## Preview

The preview pill opens `development` running as a second Senka on
`http://127.0.0.1:7788/`, from the worktree `senka-wt/preview`, with its own
`state/` (sessions copied once from the live one) and without subscription
workers or API keys -- it is for looking, not for running work. A press STARTS it
when it is down and restarts it when `development` moved. Configured in
`config/previews.json` (one entry per repository; Stvorio's is there too).
From a terminal: `node --experimental-strip-types src/preview-serve.ts [folder]`.

## Safe mode -- the door when Senka is down (owner's request, 2026-11-26)

`scripts/safe-mode.ps1`, apart from Senka on purpose: Windows PowerShell only (no
node, no Senka code, key or database), `http://127.0.0.1:7790/`, its own task
`SenkaSafeMode` at logon, run from a COPY in `%LOCALAPPDATA%\senka-safe-mode`
(token there too; the desktop shortcut "Senka Safe Mode" carries it). It shows
Senka's task, port and last log lines, restarts her (once a minute at most), and
starts ONE agent (claude, else codex) in `senka-wt/live` with the owner's words --
after saving HEAD and the uncommitted changes under `refs/safe-mode/`. A change
to the script reaches the machine only by running it again with `-Install`.

**The way in is Senka's own window** (owner, 2026-11-26): `app/main.js` opens
even with the daemon down, shows "Senka se pokreće…" while it starts it, then
"Senka ne odgovara" with the button "Pokreni boot mod", which starts the
`SenkaSafeMode` task if needed and shows its page in the same window (never
through the daemon). An open window whose daemon is silent 90 s offers the same.
The desktop shortcut stays only as the last door, for when the window itself
cannot open.

## Checks -- a share of each computer, never more (owner's decisions, 2026-11-20)

Checks (the typecheck and the tests behind `done`, a merge, or a run by hand)
take at most **50% of the main computer (8 of its 16 threads)** and **75% of
the second one (12 of 16)**: `config/check-budget.json`, changed by the owner in
Settings > Computers (kept in `%LOCALAPPDATA%\senka-check-budget\settings.json`).

- `scripts/check-budget.ps1` is the budget: a check asks for threads by its
  size (2 / 4 / 8), as many run as fit, each under a hard CPU cap of its share.
  No room in time is a red that ran nothing -- never a run outside the budget.
- `scripts/proof.ps1` takes ONE place for its typecheck and tests, and skips a
  stage the change cannot affect (no file changed: neither runs).
- `npm run test:files -- <files>` (`scripts/check.mjs`) runs inside the budget
  too, remembers what each file took, and hands the files that can run on Linux
  to the second computer when it is enabled, reachable and free.
- **A session's check may go to the rented server -- at most 2 at once, 50% of
  it** (owner, 2026-11-24, replacing "never the server"): one place per worker
  port there (8080, 8082), each on its own quarter of the processors
  (`taskset`), so two together never pass half; a third waits, then runs here.
  **Never to Fly** -- that stays the merge queue's reserve, and a merge keeps
  priority on the server's workers. `scripts/check-worker.mjs` reaches only a
  computer the owner turned on in Settings > Computers; a session's own
  whole-suite proof goes the same way (`check.mjs --all`). Order tried: the
  second PC, the server, the Linux box on this PC.
- **The Linux box on this PC** (WSL Ubuntu, `scripts/install-linux-box.ps1`,
  run once by the owner): the same worker on port 8090; its memory is set in
  Settings > Computers (written to `%USERPROFILE%\.wslconfig`, at most the PC's
  memory minus a reserve for Windows; takes effect after `wsl --shutdown`).
- Computers are found through Tailscale, the server through `heavy.lanHost`;
  found is not approved. A turned-off computer is never contacted.
- Once per computer: `scripts/install-check-budget.ps1` (every other proof on
  it joins the same budget; takes effect when `main` has the library) and
  `scripts/check-av-exclusions.ps1 -Elevate` (the antivirus leaves the tests'
  temp folder and the work copies alone -- those folders and nothing broader).

## Stvorio model knowledge (owner rule, 2026-11-13)

Every image, video, 3D, audio and storyboard model Stvorio offers has a version card in its family skill
(`kit/room/stvorio-<generator>-<family>/SKILL.md`), and a strict gate keeps a model
without a profile and a test away from the Copilot. Adding, changing or retiring a
Stvorio model is not done until its card, the generator skill's lists, `OFFERED` in
`src/kit-room.test.ts`, the sources in `docs/STVORIO-MODEL-KNOWLEDGE.md` and
`PROFILED_MODEL_IDS` in Stvorio's `src/lib/copilot-model-profiles.test.ts` moved with
it -- card first, then expose the model -- and the change is recorded in the Obsidian
vault through the `journal` tool. Stvorio's lists are read from its `development`
branch (`git show development:<file>`), never from a checkout's working tree. The whole
procedure is in that document.

## Workspace modes

The rail mode is remembered per browser and daemon. Opening the Creative rail asks
Senka to connect Blender, production Stvorio, and Unreal in the background. The
Coding rail keeps the regular MCP startup path. Blender needs the official Blender
Lab `blender-mcp` executable on the daemon's PATH and its matching extension's
bridge running in Blender (default `localhost:9876`). The similarly named PyPI
project uses a different Blender add-on.

## Image generation default (owner rule, 2026-12-21)

- Every Stvorio image job uses Nano Banana 3 at 1K unless the owner asks for another model or resolution in that message. 4K/2K and other models are never chosen on the worker's own judgement.
- Measured 2026-12-21: a 4K attempt cost 21 credits, so two of them nearly emptied a 50-credit budget; 1K keeps more attempts inside the limit.
- That is the built-in fallback. Settings > Work > Default models (owner, 2026-12-22) sets the default model per kind (pictures, video) and a default quality per model; `src/generation-defaults.ts` is the one resolver, applied to every paid render in `render-attempts.ts`: named in the request > Settings > built-in. A model or quality nobody named is refused before anything starts; the lists are the app's own `list_models`.

## Video generation (owner rule, 2026-11-05)

- audio: true is the default for every video job (Stvorio generate_video), draft and final alike. Set generate_audio true unless the owner says otherwise.
- A worker running inside Senka always calls the production Stvorio video tool through Senka's exposed MCP path: `mcp__senka__mcp__stvorio__generate_video`. Never fall back to the retired direct worker path `mcp__stvorio__generate_video`, and never use `stvorio-dev`. If `generate_video` is not offered in the current turn, start or continue a Senka turn whose request explicitly names video generation so its toolset offers the production tool; do not report that the key is missing without checking that Senka path first.
