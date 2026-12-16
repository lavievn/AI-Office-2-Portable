#requires -Version 7
<#
AI Office 2.0 - register a one-shot agent schedule (scheduler v0).
Adds the entry to data/scheduler/schedules.json, which is durable across AI Office restarts.
Registers the trigger under \AIOffice\ in Windows Task Scheduler.

Types:
  claude-resume  resume a saved Claude Code session with a prompt
  probe-test     fire, check the guards, probe readiness, log; no resume
#>
param(
    [Parameter(Mandatory)] [string] $Id,
    [Parameter(Mandatory)] [ValidateSet('claude-resume', 'probe-test')] [string] $Type,
    [Parameter(Mandatory)] [datetime] $RunAt,
    [string] $SessionId,
    [string] $Cwd = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path,
    [string] $AgentId = 'claude-desktop',
    [string] $OfficeTaskId,
    [string[]] $TaskIds = @(),
    [string] $Worktree,
    [string] $PromptFile,
    [string] $PermissionMode = 'auto',
    [int] $RetryIntervalMinutes = 5,
    [int] $MaxAttempts = 12,
    [string] $OfficeRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
)
$ErrorActionPreference = 'Stop'
if ($Type -eq 'claude-resume' -and -not $SessionId) { throw 'claude-resume needs -SessionId' }
if ($Type -eq 'claude-resume' -and -not $PromptFile) { throw 'claude-resume needs -PromptFile' }
$dataDir = Join-Path $OfficeRoot 'data\scheduler'
New-Item -ItemType Directory -Force $dataDir | Out-Null
$store = Join-Path $dataDir 'schedules.json'
$all = if (Test-Path $store) { Get-Content -Raw -Encoding utf8 $store | ConvertFrom-Json -AsHashtable } else { @{ version = 1; schedules = @() } }
if ($all.schedules | Where-Object { $_.id -eq $Id -and $_.status -notin @('cancelled') }) {
    throw "Schedule '$Id' already exists; cancel it first (no duplicate dispatch)."
}
$taskName = "AgentResume-$Id"
$entry = [ordered]@{
    id = $Id; type = $Type; taskName = $taskName
    runAt = $RunAt.ToString('o'); timeZone = (Get-TimeZone).Id
    sessionId = $SessionId; cwd = $Cwd; agentId = $AgentId; officeTaskId = $OfficeTaskId
    taskIds = $TaskIds; worktree = $Worktree; permissionMode = $PermissionMode
    prompt = $(if ($PromptFile) { Get-Content -Raw -Encoding utf8 $PromptFile } else { $null })
    retry = [ordered]@{ intervalMinutes = $RetryIntervalMinutes; maxAttempts = $MaxAttempts }
    status = 'scheduled'; attempts = 0; createdAt = (Get-Date).ToString('o')
}
$all.schedules = @($all.schedules) + @($entry)
$tmp = "$store.tmp"
($all | ConvertTo-Json -Depth 12) | Set-Content -Path $tmp -Encoding utf8
Move-Item -Force $tmp $store

$runner = Join-Path $PSScriptRoot 'Invoke-AgentResume.ps1'
$action = New-ScheduledTaskAction -Execute 'pwsh.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$runner`" -ScheduleId $Id"
$trigger = New-ScheduledTaskTrigger -Once -At $RunAt
# StartWhenAvailable: run as soon as possible if the PC was off or asleep at the time.
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 12)
Register-ScheduledTask -TaskPath '\AIOffice\' -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
$t = Get-ScheduledTask -TaskPath '\AIOffice\' -TaskName $taskName
$info = $t | Get-ScheduledTaskInfo
"registered \AIOffice\$taskName state=$($t.State) next=$($info.NextRunTime.ToString('s'))"
