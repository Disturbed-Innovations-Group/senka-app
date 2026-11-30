<#
  test-windows.ps1 -- the Windows half of the suite, split between this PC and
  the owner's second PC (npm run test:windows:split).

  Side by side:
    HERE        node scripts/run-tests.mjs windows --pc       (scripts/pc-only-tests.txt)
    SECOND PC   node scripts/run-tests.mjs windows --not-pc   (~/.claude/bin/win-run.ps1)
  Together they are the whole Windows half (src/run-tests.test.ts holds that).

  The second PC counts only when its verdict is beyond doubt: the result file
  win-run.ps1 writes when the worker really answered, for this snapshot, exit
  0, and a test summary with pass > 0 and fail 0. ANYTHING else -- no worker,
  busy, a red run, unnamed skips, no skip record, an unreadable summary -- and
  the second PC's files run HERE, all of them. A red there is never "fixed" by
  a partial rerun here, and no file list is ever parsed out of its output.

  The local runs hold the machine-wide Windows-suite slot (test-slot.ps1): at
  most one Windows suite on this PC at a time.

  WHY (2026-10-15): two Windows halves at once (a merge proof + a session) held
  this PC at 100% CPU. Measured the same day: the second PC ran the 34 portable
  files in ~175 s; 17 files need THIS PC (its desktop, ~/.claude hooks, the
  vault, the TODO list, secrets.ps1, ffmpeg) and are listed in pc-only-tests.txt.

  Exit code: the first non-zero of the two parts, else 0.
  SENKA_TEST_WIN_REMOTE=0 runs everything here. ASCII only (PS 5.1).
#>
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $env:USERPROFILE '.claude\bin'

function Say([string]$m) { Write-Host "test-windows: $m" }

function Invoke-Local([string]$Part) {
    $nodeArgs = @('scripts/run-tests.mjs', 'windows')
    if ($Part) { $nodeArgs += $Part }
    $slot = $null
    $lib = Join-Path $bin 'test-slot.ps1'
    if (Test-Path -LiteralPath $lib) { . $lib; if (Get-Command Enter-WindowsSuiteSlot -ErrorAction SilentlyContinue) { $slot = Enter-WindowsSuiteSlot } }
    else { Say "$lib missing -- running without the Windows-suite slot" }
    try {
        Push-Location $repo
        # Out-Host: the report is shown, never returned -- the function returns the exit code only.
        try { & node @nodeArgs | Out-Host; return $LASTEXITCODE } finally { Pop-Location }
    } finally { if ($slot) { Exit-WindowsSuiteSlot $slot } }
}

$winRun = Join-Path $bin 'win-run.ps1'
# Inside a test (a fixture proof): no second hop.
$remoteOk = $env:SENKA_TEST_WIN_REMOTE -ne '0' -and -not $env:NODE_TEST_CONTEXT -and (Test-Path -LiteralPath $winRun)
if (-not $remoteOk) {
    Say 'running the whole Windows half here'
    exit (Invoke-Local '')
}

# ---- the second PC's part, started first, in the background ---------------
$tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
$tmp = [IO.Path]::GetTempPath()
$resultFile = Join-Path $tmp "test-windows-$tag.json"
$outFile = Join-Path $tmp "test-windows-$tag.out"
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('node scripts/run-tests.mjs windows --not-pc'))
$remoteSec = 1200
Say 'the portable part goes to the second PC; the pc-only part runs here meanwhile'
$rp = Start-Process -FilePath 'powershell' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$winRun`"", '-RepoDir', "`"$repo`"", '-Snapshot', '-CommandB64', $b64, '-TimeoutSec', $remoteSec, '-ResultFile', "`"$resultFile`"") -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError "$outFile.err"
$null = $rp.Handle

# ---- this PC's part ---------------------------------------------------------
$pcCode = Invoke-Local '--pc'

# ---- the second PC's verdict ------------------------------------------------
# win-run.ps1 bounds itself (timeout + 120 s, 90 s of silence); this is the backstop.
if (-not $rp.WaitForExit(($remoteSec + 300) * 1000)) {
    & taskkill.exe /T /F /PID $rp.Id 2>&1 | Out-Null
    Say 'the second PC part did not end in time -- killed'
}
$rp.WaitForExit()
$rcode = $rp.ExitCode
$text = ''
foreach ($f in @($outFile, "$outFile.err")) {
    try { $text += [IO.File]::ReadAllText($f) + "`n" } catch { Say "could not read the second PC's output ${f}: $($_.Exception.Message)" }
}
Remove-Item -LiteralPath $outFile, "$outFile.err" -Force -ErrorAction SilentlyContinue
Write-Host '---- second PC ----'
Write-Host $text
Write-Host '-------------------'
$verdict = $null
if (Test-Path -LiteralPath $resultFile) {
    try { $verdict = [IO.File]::ReadAllText($resultFile) | ConvertFrom-Json } catch { Say "the second PC's result file is unreadable: $($_.Exception.Message)" }
    Remove-Item -LiteralPath $resultFile -Force -ErrorAction SilentlyContinue
}
$clean = [regex]::Replace($text, '\x1b\[[0-9;]*m?', '')
$pass = [regex]::Matches($clean, '(?m)^\S{0,3}\s*pass (\d+)\s*$') | Select-Object -Last 1
$fail = [regex]::Matches($clean, '(?m)^\S{0,3}\s*fail (\d+)\s*$') | Select-Object -Last 1
$why = $null
if ($null -eq $verdict) { $why = "no verdict from the second PC (exit $rcode)" }
elseif ([string]$verdict.stage -ne 'done' -or $null -eq $verdict.exit -or [int]$verdict.exit -ne $rcode) { $why = "the second PC's verdict does not match its exit ($rcode)" }
elseif ($rcode -ne 0) { $why = "the portable part was not green on the second PC (exit $rcode)" }
elseif ($clean -match 'no skip record from the run|would run NOWHERE') { $why = 'the second PC could not prove every test ran' }
elseif ($null -eq $pass -or $null -eq $fail -or [int]$pass.Groups[1].Value -le 0 -or [int]$fail.Groups[1].Value -ne 0) { $why = 'no clean test summary from the second PC' }

if ($null -eq $why) {
    Say "the second PC ran the portable part green ($($pass.Groups[1].Value) passed)"
    $restCode = 0
} elseif ($pcCode -ne 0) {
    # Already red here; the verdict cannot turn green, so the PC is not loaded twice.
    Say "$why -- not rerun here: the pc-only part is already red (exit $pcCode)"
    # ...and it must STAY red: the proof runs the red pc-only files once more,
    # alone, and would call the suite green with the portable part proven
    # nowhere. Without the failure record it refuses that rerun.
    if ($env:PROOF_TEST_FAILURES_FILE) { Remove-Item -LiteralPath $env:PROOF_TEST_FAILURES_FILE -Force -ErrorAction SilentlyContinue }
    $restCode = 0
} else {
    Say "$why -- the portable part runs HERE, all of it"
    $restCode = Invoke-Local '--not-pc'
}
if ($pcCode -ne 0) { exit $pcCode }
exit $restCode
