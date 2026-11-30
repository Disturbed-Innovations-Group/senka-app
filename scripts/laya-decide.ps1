<#
.SYNOPSIS
  Ask the local Laya server one routing question, by hand.

.DESCRIPTION
  The same three-way question the daemon's shadow asks (src/laya-shadow.ts), so
  what you see here is what gets logged there. For looking at one request, not
  for automation.

.EXAMPLE
  powershell -NoProfile -File scripts/laya-decide.ps1 -State 'Fix a typo in the README'
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$State,
  [int]$Port = 8000
)

$ErrorActionPreference = 'Stop'

# [ordered], not @{}: Laya's answer depends on the ORDER the options arrive in
# (measured 2026-09-24 -- the same request came back 'hard' or 'standard' by
# order alone), and a plain hashtable reorders them. This must match the order
# in src/laya-shadow.ts QUESTION or the two disagree about the same text.
# `model` names the fine-tuned checkpoint (src/laya-shadow.ts CHECKPOINT); the
# Senka server refuses requests that leave it out.
$body = [ordered]@{
  model     = 'typed-decisions'
  state     = @{ request = $State }
  questions = @{
    klass = [ordered]@{
      type         = 'choice'
      instructions = 'How demanding is this request for a coding assistant?'
      criteria     = [ordered]@{
        light    = 'Reading, listing, looking something up or answering a short question. No changes.'
        standard = 'An ordinary, well-scoped change or task with no special risk.'
        hard     = 'Many files or a whole system; security, auth, data, billing, production or migrations; debugging an unknown cause; design and trade-offs.'
        frontier = 'Designing or re-architecting a whole system, or a high-stakes decision that is expensive to reverse.'
      }
    }
  }
} | ConvertTo-Json -Depth 10

try {
  $r = Invoke-RestMethod -Method POST -Uri "http://127.0.0.1:$Port/v1/systemone" -ContentType 'application/json; charset=utf-8' `
    -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 15
} catch {
  Write-Host "laya-serve did not answer on 127.0.0.1:$Port -- $($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Start it with: powershell -NoProfile -File scripts/laya-start.ps1'
  exit 1
}
$a = $r.answers.klass
if ($null -eq $a -or $null -eq $a.choice) {
  Write-Host 'laya-serve answered, but not with a "klass" choice -- the response shape changed:' -ForegroundColor Red
  $r | ConvertTo-Json -Depth 6 | Write-Host
  exit 1
}
Write-Host ("{0}  (confidence {1})" -f $a.choice, $a.confidence)
$a.probabilities | Format-List
