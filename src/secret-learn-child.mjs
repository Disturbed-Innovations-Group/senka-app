// Child of secret-learn.ts: prints the ONE variable named in argv as JSON, to a
// pipe the daemon reads. A file, not `node -e`: secrets.ps1 is called with
// -File, and PowerShell binds a child's `-e` as one of its own parameters
// ("parameter name '' is ambiguous", measured 2026-10-25).
process.stdout.write(JSON.stringify(process.env[process.argv[2] ?? ''] ?? null));
