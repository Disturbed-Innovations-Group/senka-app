# Write delegates and `adopt`

A worker can split a job into pieces that run side by side, each in its own git worktree.

## Tools

| Tool | What it does | Policy |
|---|---|---|
| `delegate` (`mode: "read"`, default) | Read-only sub-task, as before. Unchanged. | Not gated (its own calls are). |
| `delegate` (`mode: "write"`) | New branch `delegate/<session>/<n>` off the caller's current HEAD, own worktree (`<repo>-wt/delegates/<session>-<n>`). Tools: read set + `write`, `edit`, `bash`, `plan`. Never `delegate`, `submit_merge`, `ask_owner`, `adopt`. | Write-class: refused in plan mode and with an unresolved work folder; otherwise allowed. |
| `adopt(branch)` | Cherry-picks (`-x`) the delegate's commits into the caller's branch. Conflict: `cherry-pick --abort`, HEAD checked back, `ok:false` + conflicting files. | Write-class (as above). Only branches this session's delegates made (daemon record). Refused on a detached HEAD, on `development` and on the remote default. |

Both are offered only when the session is not in plan mode (the daemon supplies `adopt`, and the
`mode` parameter appears only with it). Non-owner sessions get them too; the fence is the same.

## After a write delegate finishes

1. Nothing changed (no commits, no loose files, HEAD = base): worktree and branch removed.
2. Otherwise the repository proof runs in the delegate worktree (`proof.ts`).
3. Loose files are committed BY NAME on its behalf only if the proof did not fail AND the commit
   goes through `gate()` (policy + commit-time proof hook + owner hooks). A failed proof or a
   refused commit leaves the files uncommitted and the result says why.
4. Result to the caller (JSON): `branch, worktree, base, commits, diffstat, proof (pass|fail|unavailable),
   proofDetail, committedBy, uncommitted, notes, report`.

Adopted worktrees are removed without `--force` (node_modules junction unlinked first); the branch
is kept as the record. Anything holding work is reported and left.

## Parallelism

Consecutive `delegate` calls in one model step start together, capped at 4
(`SENKA_DELEGATE_PARALLEL`). Results go back in call order. Every other tool keeps its sequential
place. Progress of write delegates is broadcast as `delegate-progress` events with `n`.
