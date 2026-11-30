<#
.SYNOPSIS
  Senka safe mode: a tiny service apart from Senka, to look at her, restart her
  and start one agent to repair her when she cannot do it herself.

.DESCRIPTION
  Owner's request 2026-11-26: Senka was down 4 h 39 min and came back only
  because an editor with an agent in it happened to be installed. This is that
  door, always there.

  On purpose it shares NOTHING with Senka: Windows PowerShell 5.1 and .NET only
  (no node, no npm, no Senka module, config, key or database), its own port,
  its own folder under %LOCALAPPDATA%, its own scheduled task, and it runs from
  a COPY of this file in that folder -- a broken merge in Senka's folder cannot
  break it. SENKA_* variables are dropped at start, so an agent it starts never
  inherits a Senka environment.

  Loopback only, and every call but the page needs the token in X-Safe-Token.
  The token is made at first start in its own folder and is never logged. The
  Host header must name loopback (DNS rebinding) and no CORS is answered, so a
  web page cannot call it.

  GET  /         the page (no data; it reads the token from the address's #fragment)
  GET  /status   Senka's task, port, an HTTP probe, her last log lines, the last agent run
  POST /restart  stop the task, free the port, start the task -- at most once a minute
  POST /repair   {"prompt": "...", "agent": "claude"|"codex"} -- a git snapshot first,
                 then the agent in Senka's folder; one at a time

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\safe-mode.ps1 -Install
  Start-ScheduledTask SenkaSafeMode
  powershell -NoProfile -ExecutionPolicy Bypass -File "$env:LOCALAPPDATA\senka-safe-mode\safe-mode.ps1"
#>
[CmdletBinding()]
param(
    [int]$Port = 7790,
    [string]$TaskName = 'Senka',
    [int]$TargetPort = 7777,
    [string]$Live = (Join-Path $env:USERPROFILE 'senka-wt\live'),
    [string]$LogDir = '',
    [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'senka-safe-mode'),
    [string]$SelfTask = 'SenkaSafeMode',
    [switch]$Install,
    [switch]$NoShortcut,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Continue'
if (-not $LogDir) { $LogDir = Join-Path $Live 'state' }
$RESTART_COOLDOWN_S = 60

# --- safe-mode core (src/safe-mode.test.ts runs this block verbatim) ---

<#
  May this request go on? Pure. The Host must name loopback on our port (a
  page on another site that rebinds its name to 127.0.0.1 sends its own name),
  and everything but the page needs the token, compared case-sensitively.
#>
function Test-SafeRequest {
    param([string]$HostHeader, [string]$Token, [string]$Given, [int]$Port, [bool]$NeedsToken)
    if ($HostHeader -notin @("127.0.0.1:$Port", "localhost:$Port")) {
        return @{ Ok = $false; Status = 403; Why = 'this service answers loopback only' }
    }
    if (-not $NeedsToken) { return @{ Ok = $true; Status = 200; Why = '' } }
    if ([string]::IsNullOrEmpty($Token) -or $Given -cne $Token) {
        return @{ Ok = $false; Status = 401; Why = 'missing or wrong X-Safe-Token' }
    }
    return @{ Ok = $true; Status = 200; Why = '' }
}

<# Seconds before the next restart may run; 0 = now. -1 = never restarted. Pure. #>
function Get-RestartWait {
    param([double]$SinceLast, [int]$Cooldown)
    if ($SinceLast -lt 0 -or $SinceLast -ge $Cooldown) { return 0 }
    return [int][math]::Ceiling($Cooldown - $SinceLast)
}

<#
  The cmd.exe arguments that run one agent. Pure. The owner's text reaches the
  agent through $PromptFile on stdin, never on a command line: nothing typed in
  the page can become a shell command.
#>
function Get-AgentCommand {
    param([string]$Agent, [string]$Exe, [string]$PromptFile, [string]$OutFile)
    switch ($Agent) {
        'claude' { return "/d /s /c `"`"$Exe`" -p --dangerously-skip-permissions < `"$PromptFile`" > `"$OutFile`" 2>&1`"" }
        'codex' { return "/d /s /c `"`"$Exe`" exec --dangerously-bypass-approvals-and-sandbox - < `"$PromptFile`" > `"$OutFile`" 2>&1`"" }
        default { return $null }
    }
}

<# What the agent is told, around the owner's own words. Pure. #>
function Get-RepairPrompt {
    param([string]$Request, [string]$Folder, [string]$LogDir, [string]$TaskName, [int]$TargetPort,
        [string]$Head, [string]$HeadRef, [string]$WipRef)
    $wip = if ($WipRef) { "; the uncommitted changes as $WipRef (git stash apply $WipRef brings them back)" } else { '; there were no uncommitted changes' }
    @(
        "Senka safe mode started you. Senka is the local daemon in this folder ($Folder); the Windows scheduled task '$TaskName' starts it and it listens on port $TargetPort. It is down or not answering, and the owner asked for a repair.",
        '',
        "A snapshot was taken before you started: HEAD $Head is kept as $HeadRef$wip. Untracked files are not in it.",
        "Its logs: $LogDir\daemon.log (the launcher) and the newest $LogDir\daemon-*.log (the daemon's own output).",
        '',
        'Rules: find the cause in the logs first. Make the smallest change that brings Senka back. Never delete data: not the state folder, not sessions, not files you did not create. Do not push and do not merge. Do not stop or restart anything but Senka itself. At the end, say in a few lines what was wrong, what you changed, and how to undo it.',
        '',
        "The owner's request:",
        $Request
    ) -join "`r`n"
}

<#
  Keep what an agent could undo, before it starts: HEAD and the uncommitted
  changes as refs under refs/safe-mode/. The working tree is not touched (stash
  create records, it does not clean). Throws -- and then no agent starts --
  when the folder is not git or a ref cannot be written.
#>
function New-Snapshot {
    param([string]$Folder)
    $head = (& git -C $Folder rev-parse HEAD 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $head) { throw "$Folder is not a git folder (git rev-parse failed)" }
    $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
    $headRef = "refs/safe-mode/$ts-head"
    & git -C $Folder update-ref $headRef $head 2>$null
    if ($LASTEXITCODE -ne 0) { throw "could not write $headRef" }
    $wip = (& git -C $Folder stash create 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'git stash create failed' }
    $wipRef = $null
    if ($wip) {
        $wipRef = "refs/safe-mode/$ts-wip"
        & git -C $Folder update-ref $wipRef $wip 2>$null
        if ($LASTEXITCODE -ne 0) { throw "could not write $wipRef" }
    }
    return [ordered]@{ head = $head; headRef = $headRef; wipRef = $wipRef }
}

# --- end safe-mode core ---

function Write-SafeLog([string]$Line) {
    $f = Join-Path $DataDir 'safe-mode.log'
    try {
        if ((Test-Path -LiteralPath $f) -and (Get-Item -LiteralPath $f).Length -gt 1MB) { Move-Item -LiteralPath $f -Destination "$f.1" -Force }
        "[$(Get-Date -Format o)] $Line" | Add-Content -LiteralPath $f -Encoding utf8
    } catch { }
}

function Get-Token {
    $f = Join-Path $DataDir 'token'
    if (Test-Path -LiteralPath $f) {
        $t = ([IO.File]::ReadAllText($f)).Trim()
        if ($t.Length -ge 32) { return $t }
    }
    $b = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
    $t = -join ($b | ForEach-Object { $_.ToString('x2') })
    [IO.File]::WriteAllText($f, $t)
    return $t
}

New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

if ($Uninstall) {
    Unregister-ScheduledTask -TaskName $SelfTask -Confirm:$false -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Senka Safe Mode.url') -ErrorAction SilentlyContinue
    Write-Host "Removed the $SelfTask task. Its folder $DataDir is kept (logs, agent runs)."
    exit 0
}

if ($Install) {
    if ($Port -eq $TargetPort) { Write-Host "Port $Port is Senka's own; pick another." -Foreground Red; exit 1 }
    $copy = Join-Path $DataDir 'safe-mode.ps1'
    if ($PSCommandPath -ne $copy) { Copy-Item -LiteralPath $PSCommandPath -Destination $copy -Force }
    $arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$copy`" -Port $Port -TaskName `"$TaskName`" -TargetPort $TargetPort -Live `"$Live`" -LogDir `"$LogDir`" -DataDir `"$DataDir`""
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg -WorkingDirectory $DataDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $SelfTask -Action $action -Trigger $trigger -Settings $settings `
        -Description "Senka safe mode on 127.0.0.1:$Port (apart from Senka)" -Force | Out-Null
    $token = Get-Token
    if (-not $NoShortcut) {
        # The token rides in the #fragment, which a browser never sends to the server.
        $url = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Senka Safe Mode.url'
        [IO.File]::WriteAllText($url, "[InternetShortcut]`r`nURL=http://127.0.0.1:$Port/#$token`r`n")
    }
    Stop-ScheduledTask -TaskName $SelfTask -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName $SelfTask
    Write-Host "Registered and started $($SelfTask): http://127.0.0.1:$Port/ (runs $copy at logon)."
    if (-not $NoShortcut) { Write-Host "Desktop shortcut: Senka Safe Mode (it carries the token)." }
    exit 0
}

# ---------------------------------------------------------------- the service

Get-ChildItem env: | Where-Object { $_.Name -like 'SENKA_*' } | ForEach-Object { Remove-Item -LiteralPath "env:$($_.Name)" }
if ($Port -eq $TargetPort) { Write-SafeLog "refused: port $Port is Senka's own"; exit 1 }
$token = Get-Token
$script:lastRestart = $null
$script:run = $null
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'

function Get-Listeners([int]$P) {
    @(Get-NetTCPConnection -LocalPort $P -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
}

function Get-Probe {
    foreach ($scheme in 'https', 'http') {
        $code = (& $curl -sk -o NUL -m 5 -w '%{http_code}' "$($scheme)://127.0.0.1:$TargetPort/" 2>$null | Out-String).Trim()
        if ($code -and $code -ne '000') { return "$scheme $code" }
    }
    return 'no answer'
}

function Get-Tail([string]$File, [int]$Lines) {
    # Plain strings, and the comma keeps one line an array. Measured 2026-11-26: a
    # line straight from Get-Content carries PSPath/PSProvider, which ConvertTo-Json
    # walked for ~60 s per /status.
    if (-not $File -or -not (Test-Path -LiteralPath $File)) { return , [string[]]@() }
    try { return , [string[]]@(Get-Content -LiteralPath $File -Tail $Lines -Encoding utf8 -ErrorAction Stop) } catch { return , [string[]]@("(could not read: $($_.Exception.Message))") }
}

function Get-Status {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $info = if ($task) { Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue }
    $probe = Get-Probe
    $launch = Get-ChildItem -LiteralPath $LogDir -Filter 'daemon-*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $agent = $null
    if ($script:run) {
        $p = $script:run.Process
        $agent = [ordered]@{
            id = $script:run.Id; agent = $script:run.Agent; started = $script:run.Started
            running = -not $p.HasExited; exit = $(if ($p.HasExited) { $p.ExitCode } else { $null })
            snapshot = $script:run.Snapshot; output = Get-Tail $script:run.Out 40
        }
    }
    [ordered]@{
        at = (Get-Date -Format o)
        senka = [ordered]@{
            up = ($probe -match ' [23]\d\d$')
            answer = $probe
            listening = @(Get-Listeners $TargetPort)
            task = $(if ($task) { [string]$task.State } else { "no task named $TaskName" })
            lastRun = $(if ($info) { $info.LastRunTime.ToString('o') })
            lastResult = $(if ($info) { $info.LastTaskResult })
            folder = $Live
        }
        daemonLog = Get-Tail (Join-Path $LogDir 'daemon.log') 30
        launchLog = [ordered]@{ file = $(if ($launch) { $launch.Name }); lines = Get-Tail $(if ($launch) { $launch.FullName }) 40 }
        agent = $agent
    }
}

function Invoke-Restart {
    $since = if ($script:lastRestart) { ([datetime]::UtcNow - $script:lastRestart).TotalSeconds } else { -1 }
    $wait = Get-RestartWait -SinceLast $since -Cooldown $RESTART_COOLDOWN_S
    if ($wait -gt 0) { return @{ Status = 429; Body = @{ error = "a restart ran less than $RESTART_COOLDOWN_S s ago; try again in $wait s" } } }
    $script:lastRestart = [datetime]::UtcNow
    $steps = @()
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop; $steps += "stopped task $TaskName" } catch { $steps += "stop task: $($_.Exception.Message)" }
    for ($i = 0; $i -lt 10 -and (Get-Listeners $TargetPort).Count -gt 0; $i++) { Start-Sleep -Seconds 1 }
    foreach ($p in (Get-Listeners $TargetPort)) {
        if ($p -eq $PID) { continue }
        $out = (& taskkill.exe /pid $p /T /F 2>&1 | Out-String).Trim()
        $steps += "freed port $($TargetPort): pid $p ($out)"
    }
    try { Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop; $steps += "started task $TaskName" } catch {
        $steps += "start task: $($_.Exception.Message)"
        return @{ Status = 500; Body = @{ steps = $steps; error = 'the task did not start' } }
    }
    for ($i = 0; $i -lt 20 -and (Get-Listeners $TargetPort).Count -eq 0; $i++) { Start-Sleep -Seconds 1 }
    $steps += "port $($TargetPort): $(if ((Get-Listeners $TargetPort).Count) { 'listening' } else { 'not listening yet -- see /status' })"
    return @{ Status = 202; Body = @{ steps = $steps } }
}

function Find-Agent([string]$Name) {
    $c = Get-Command "$Name.cmd" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($c) { return $c.Source }
    $f = Join-Path $env:APPDATA "npm\$Name.cmd"
    if (Test-Path -LiteralPath $f) { return $f }
    return $null
}

function Invoke-Repair([string]$Body) {
    if ($script:run -and -not $script:run.Process.HasExited) { return @{ Status = 409; Body = @{ error = "agent run $($script:run.Id) is still running" } } }
    $req = $null
    try { $req = $Body | ConvertFrom-Json } catch { }
    $text = if ($req) { [string]$req.prompt } else { $Body }
    if (-not $text.Trim()) { return @{ Status = 400; Body = @{ error = 'say what to repair: {"prompt": "..."}' } } }
    $want = if ($req -and $req.agent) { @([string]$req.agent) } else { @('claude', 'codex') }
    $agent = $null; $exe = $null
    foreach ($a in $want) { $e = Find-Agent $a; if ($e -and (Get-AgentCommand -Agent $a -Exe 'x' -PromptFile 'x' -OutFile 'x')) { $agent = $a; $exe = $e; break } }
    if (-not $agent) { return @{ Status = 503; Body = @{ error = "no agent found ($($want -join ', '))" } } }
    try { $snap = New-Snapshot -Folder $Live } catch {
        Write-SafeLog "repair refused: no snapshot: $($_.Exception.Message)"
        return @{ Status = 500; Body = @{ error = "no snapshot, so no agent was started: $($_.Exception.Message)" } }
    }
    $id = Get-Date -Format 'yyyyMMdd-HHmmss'
    $runs = Join-Path $DataDir 'runs'
    New-Item -ItemType Directory -Force -Path $runs | Out-Null
    $promptFile = Join-Path $runs "$id.prompt.txt"
    $out = Join-Path $runs "$id.out.log"
    $prompt = Get-RepairPrompt -Request $text -Folder $Live -LogDir $LogDir -TaskName $TaskName -TargetPort $TargetPort `
        -Head $snap.head -HeadRef $snap.headRef -WipRef $snap.wipRef
    [IO.File]::WriteAllText($promptFile, $prompt, (New-Object Text.UTF8Encoding($false)))
    try {
        $p = Start-Process -FilePath $env:ComSpec -ArgumentList (Get-AgentCommand -Agent $agent -Exe $exe -PromptFile $promptFile -OutFile $out) `
            -WorkingDirectory $Live -WindowStyle Hidden -PassThru -ErrorAction Stop
    } catch {
        Write-SafeLog "repair $($id): $agent did not start: $($_.Exception.Message)"
        return @{ Status = 500; Body = @{ error = "$agent did not start: $($_.Exception.Message)"; snapshot = $snap } }
    }
    $script:run = @{ Id = $id; Agent = $agent; Started = (Get-Date -Format o); Process = $p; Out = $out; Snapshot = $snap }
    Write-SafeLog "repair $id started: $agent (pid $($p.Id)) in $Live; snapshot $($snap.headRef) $($snap.wipRef); request of $($text.Length) chars"
    return @{ Status = 202; Body = [ordered]@{ id = $id; agent = $agent; pid = $p.Id; snapshot = $snap; output = $out } }
}

$PAGE = @'
<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Senka safe mode</title>
<style>body{font:15px "Segoe UI",sans-serif;background:#141210;color:#eee;max-width:900px;margin:24px auto;padding:0 16px}
button,select{font:inherit;padding:8px 14px;margin:4px 8px 4px 0;border-radius:6px;border:1px solid #555;background:#2a2622;color:#f3e6cf;cursor:pointer}
textarea{width:100%;box-sizing:border-box;height:90px;font:inherit;background:#1c1a17;color:#eee;border:1px solid #444;border-radius:6px;padding:8px}
pre{white-space:pre-wrap;background:#1c1a17;padding:12px;border-radius:6px;font-size:12px;max-height:60vh;overflow:auto}#s{font-weight:600;font-size:18px}</style>
<h2>Senka safe mode</h2>
<p id="s">...</p>
<button onclick="st()">Stanje</button><button onclick="act('/restart')">Restartuj Senku</button>
<p>&Scaron;ta agent treba da popravi:</p>
<textarea id="p">Senka ne radi. Pro&#269;itaj logove, na&#273;i uzrok i popravi tako da se Senka ponovo podigne.</textarea>
<button onclick="act('/repair',{prompt:document.getElementById('p').value,agent:document.getElementById('a').value})">Pokreni agenta za popravku</button>
<select id="a"><option value="">automatski</option><option>claude</option><option>codex</option></select>
<pre id="o"></pre>
<script>
let t=location.hash.slice(1);if(!t){t=prompt('Klju\u010d za safe mode:')||''}
const H={'X-Safe-Token':t,'Content-Type':'application/json'},o=document.getElementById('o'),s=document.getElementById('s');
async function call(m,u,b){const r=await fetch(u,{method:m,headers:H,body:b?JSON.stringify(b):undefined});return [r.status,await r.json().catch(()=>({}))]}
async function st(){const [c,j]=await call('GET','/status');if(c!==200){s.textContent='Gre\u0161ka '+c+': '+(j.error||'');return}
s.textContent=j.senka.up?'Senka radi':'Senka NE radi';o.textContent=JSON.stringify(j,null,2)}
async function act(u,b){const [c,j]=await call('POST',u,b||{});o.textContent=c+'\n'+JSON.stringify(j,null,2);setTimeout(st,5000)}
st();setInterval(st,15000);
</script>
'@

function Send-Response($Stream, [int]$Status, $Body, [string]$Type = 'application/json') {
    $text = if ($Type -eq 'application/json') { ConvertTo-Json -InputObject $Body -Depth 6 -Compress } else { [string]$Body }
    $bytes = [Text.Encoding]::UTF8.GetBytes($text)
    $reason = @{ 200 = 'OK'; 202 = 'Accepted'; 400 = 'Bad Request'; 401 = 'Unauthorized'; 403 = 'Forbidden'; 404 = 'Not Found'; 409 = 'Conflict'; 413 = 'Payload Too Large'; 429 = 'Too Many Requests'; 500 = 'Internal Server Error'; 503 = 'Service Unavailable' }[$Status]
    $head = "HTTP/1.1 $Status $reason`r`nContent-Type: $Type; charset=utf-8`r`nContent-Length: $($bytes.Length)`r`nCache-Control: no-store`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n"
    $hb = [Text.Encoding]::ASCII.GetBytes($head)
    $Stream.Write($hb, 0, $hb.Length); $Stream.Write($bytes, 0, $bytes.Length); $Stream.Flush()
}

function Invoke-Connection($Client) {
    $s = $Client.GetStream(); $s.ReadTimeout = 5000; $s.WriteTimeout = 5000
    $r = New-Object IO.StreamReader($s, (New-Object Text.UTF8Encoding($false)), $false, 4096, $true)
    $first = $r.ReadLine()
    if (-not $first) { return }
    $parts = $first -split ' '
    $method = $parts[0]; $path = (([string]$parts[1]) -split '\?')[0]
    $h = @{}
    while ($true) {
        $l = $r.ReadLine()
        if ($null -eq $l -or $l -eq '') { break }
        $i = $l.IndexOf(':')
        if ($i -gt 0) { $h[$l.Substring(0, $i).Trim().ToLowerInvariant()] = $l.Substring($i + 1).Trim() }
    }
    $len = 0; [void][int]::TryParse([string]$h['content-length'], [ref]$len)
    if ($len -gt 65536) { Send-Response $s 413 @{ error = 'too large' }; return }
    $body = ''
    if ($len -gt 0) {
        $buf = New-Object char[] 4096; $sb = New-Object Text.StringBuilder
        while ([Text.Encoding]::UTF8.GetByteCount($sb.ToString()) -lt $len) {
            $n = $r.Read($buf, 0, $buf.Length); if ($n -le 0) { break }
            [void]$sb.Append($buf, 0, $n)
        }
        $body = $sb.ToString()
    }
    $isPage = ($method -eq 'GET' -and $path -eq '/')
    $auth = Test-SafeRequest -HostHeader ([string]$h['host']) -Token $token -Given ([string]$h['x-safe-token']) -Port $Port -NeedsToken (-not $isPage)
    $status = $auth.Status
    if (-not $auth.Ok) { Send-Response $s $status @{ error = $auth.Why } }
    else {
        switch ("$method $path") {
            'GET /' { Send-Response $s 200 $PAGE 'text/html' }
            'GET /status' { Send-Response $s 200 (Get-Status) }
            'POST /restart' { $res = Invoke-Restart; $status = $res.Status; Send-Response $s $status $res.Body; Write-SafeLog "restart: $(($res.Body.steps + $res.Body.error) -join '; ')" }
            'POST /repair' { $res = Invoke-Repair $body; $status = $res.Status; Send-Response $s $status $res.Body }
            default { $status = 404; Send-Response $s 404 @{ error = 'GET /status, POST /restart, POST /repair' } }
        }
    }
    Write-SafeLog "$method $path -> $status"
}

$listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $Port)
try { $listener.Start() } catch { Write-SafeLog "cannot listen on 127.0.0.1:$($Port): $($_.Exception.Message)"; exit 1 }
Write-SafeLog "listening on http://127.0.0.1:$Port/ (pid $PID) for task $TaskName, port $TargetPort, folder $Live"
while ($true) {
    $client = $listener.AcceptTcpClient()
    try { Invoke-Connection $client } catch { Write-SafeLog "request failed: $($_.Exception.Message)" } finally { $client.Close() }
}
