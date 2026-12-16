#requires -Version 7
<#
AI Office 2.0 - Agent auto-resume runner (scheduler v0).
Triggered by Windows Task Scheduler. Reads one schedule from data/scheduler/schedules.json.

Steps:
- Check the guards: one instance per session, no duplicate resume, a schedule runs once.
- Probe Claude Code readiness and classify the outcome as quota, auth, network or process.
- Retry every N minutes for at most M attempts.
- Resume the saved session, or run a probe only when the schedule's type is 'probe-test'.
- Log every step and post progress to AI Office.

The office token is read from data/.office-token and is never logged.
#>
param(
    [Parameter(Mandatory)] [string] $ScheduleId,
    [string] $OfficeRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
)
$ErrorActionPreference = 'Stop'
$dataDir   = Join-Path $OfficeRoot 'data\scheduler'
$store     = Join-Path $dataDir 'schedules.json'
$logDir    = Join-Path $dataDir 'logs'
$lockDir   = Join-Path $dataDir 'locks'
New-Item -ItemType Directory -Force $logDir, $lockDir | Out-Null
$log = Join-Path $logDir ("{0}.log" -f $ScheduleId)

function Write-Log([string]$msg) {
    $line = "{0} [{1}] {2}" -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz'), $PID, $msg
    Add-Content -Path $log -Value $line -Encoding utf8
}

function Read-Store {
    # A schedule file that cannot be parsed is never overwritten; fail loudly instead.
    $raw = Get-Content -Raw -Encoding utf8 $store
    return ($raw | ConvertFrom-Json -AsHashtable)
}

function Save-Store($all) {
    $tmp = "$store.tmp"
    ($all | ConvertTo-Json -Depth 12) | Set-Content -Path $tmp -Encoding utf8
    Move-Item -Force $tmp $store
}

function Update-Schedule([scriptblock]$change) {
    $all = Read-Store
    $s = $all.schedules | Where-Object { $_.id -eq $ScheduleId } | Select-Object -First 1
    & $change $s
    Save-Store $all
    return $s
}

function Send-Office([string]$taskId, [string]$message) {
    if (-not $taskId) { return }
    try {
        $tokenFile = Join-Path $OfficeRoot 'data\.office-token'
        $token = (Get-Content -Raw $tokenFile).Trim()
        $body = @{ message = $message } | ConvertTo-Json -Compress
        Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:4800/api/external-worker/tasks/$taskId/progress" `
            -Headers @{ 'x-office-token' = $token } -ContentType 'application/json; charset=utf-8' `
            -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 15 | Out-Null
        Write-Log "office: progress posted to $taskId"
    } catch {
        Write-Log "office: post failed ($($_.Exception.Message)); continuing"
    }
}

# Map raw CLI output to one failure class. 'ready' means the CLI answered.
function Get-FailureClass([int]$exitCode, [string]$text) {
    $t = $text.ToLowerInvariant()
    if ($t -match 'not logged in|/login|please run /login|invalid api key|401|unauthori[sz]ed|oauth token|authentication') { return 'auth' }
    if ($t -match 'usage limit|limit reached|rate limit|quota|429|you.ve reached|resets at|out of (credits|usage)') { return 'quota' }
    if ($t -match 'enotfound|econnrefused|econnreset|etimedout|getaddrinfo|socket hang up|network|fetch failed|unable to connect|503|502|overloaded') { return 'network' }
    if ($exitCode -eq 0) { return 'ready' }
    return 'process'
}

function Invoke-Claude([string[]]$cliArgs, [string]$cwd, [int]$timeoutSec) {
    $out = Join-Path $logDir ("{0}.{1}.out.txt" -f $ScheduleId, (Get-Date -Format 'yyyyMMddHHmmss'))
    $psi = [Diagnostics.ProcessStartInfo]::new('claude')
    foreach ($a in $cliArgs) { $psi.ArgumentList.Add($a) }
    $psi.WorkingDirectory = $cwd
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $p = [Diagnostics.Process]::Start($psi)
    $stdout = $p.StandardOutput.ReadToEndAsync()
    $stderr = $p.StandardError.ReadToEndAsync()
    if ($timeoutSec -gt 0 -and -not $p.WaitForExit($timeoutSec * 1000)) {
        try { $p.Kill($true) } catch {}
        Set-Content -Path $out -Value "TIMEOUT after $timeoutSec s" -Encoding utf8
        return @{ exit = -1; text = 'process timeout'; file = $out }
    }
    $p.WaitForExit()
    $text = $stdout.Result + "`n" + $stderr.Result
    Set-Content -Path $out -Value $text -Encoding utf8
    return @{ exit = $p.ExitCode; text = $text; file = $out }
}

function Register-Retry($s, [int]$attempt) {
    $at = (Get-Date).AddMinutes([int]$s.retry.intervalMinutes)
    $name = "$($s.taskName)-retry$attempt"
    $action = New-ScheduledTaskAction -Execute 'pwsh.exe' `
        -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -ScheduleId $ScheduleId"
    $trigger = New-ScheduledTaskTrigger -Once -At $at
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun -MultipleInstances IgnoreNew `
        -ExecutionTimeLimit (New-TimeSpan -Hours 12)
    Register-ScheduledTask -TaskPath '\AIOffice\' -TaskName $name -Action $action -Trigger $trigger `
        -Settings $settings -Force | Out-Null
    Write-Log "retry: registered \AIOffice\$name at $($at.ToString('s'))"
}

# --- main -------------------------------------------------------------------
Write-Log "start schedule=$ScheduleId"
$s = (Read-Store).schedules | Where-Object { $_.id -eq $ScheduleId } | Select-Object -First 1
if (-not $s) { Write-Log 'abort: schedule not found'; exit 2 }
if ($s.status -in @('completed', 'running', 'cancelled', 'failed-auth')) {
    Write-Log "skip: schedule status is '$($s.status)' (runs once)"; exit 0
}

# Guard 1: lock per session (or per schedule for probe tests).
$lockKey = if ($s.sessionId) { $s.sessionId } else { $ScheduleId }
$lock = Join-Path $lockDir "$lockKey.lock"
if (Test-Path $lock) {
    $other = [int](Get-Content -Raw $lock)
    if (Get-Process -Id $other -ErrorAction SilentlyContinue) { Write-Log "skip: lock held by live PID $other"; exit 0 }
    Write-Log "lock: stale lock from PID $other removed"
}
Set-Content -Path $lock -Value $PID -NoNewline
try {
    # Guard 2: never resume a session that a claude process already has open.
    if ($s.type -eq 'claude-resume') {
        $dup = Get-CimInstance Win32_Process -Filter "Name='claude.exe' OR Name='node.exe'" |
            Where-Object { $_.CommandLine -and $_.CommandLine -match [regex]::Escape($s.sessionId) }
        if ($dup) { Write-Log "skip: session already open in PID $($dup.ProcessId -join ',')"; exit 0 }
    }

    $attempt = [int]$s.attempts + 1
    $null = Update-Schedule { param($x) $x.attempts = $attempt; $x.lastAttemptAt = (Get-Date).ToString('o') }

    # Readiness probe: one tiny print-mode call on the cheapest model.
    $probe = Invoke-Claude @('-p', 'Reply with exactly: OK', '--model', 'haiku') $s.cwd 180
    $class = Get-FailureClass $probe.exit $probe.text
    if ($class -eq 'ready' -and $probe.text -notmatch 'OK') { $class = 'process' }
    Write-Log "probe: attempt=$attempt exit=$($probe.exit) class=$class output=$($probe.file)"

    if ($class -ne 'ready') {
        $max = [int]$s.retry.maxAttempts
        if ($class -eq 'auth') {
            $null = Update-Schedule { param($x) $x.status = 'failed-auth'; $x.lastError = 'auth' }
            Send-Office $s.officeTaskId "Scheduler ${ScheduleId}: Claude Code is not authenticated. The Owner must run 'claude' then '/login'. No retry."
            exit 3
        }
        if ($attempt -lt $max) {
            $null = Update-Schedule { param($x) $x.status = 'waiting-retry'; $x.lastError = $class }
            Register-Retry $s $attempt
            Send-Office $s.officeTaskId "Scheduler ${ScheduleId}: attempt $attempt/$max not ready ($class). Retry in $($s.retry.intervalMinutes) min."
            exit 0
        }
        $null = Update-Schedule { param($x) $x.status = "failed-$class"; $x.lastError = $class }
        Send-Office $s.officeTaskId "Scheduler ${ScheduleId}: gave up after $attempt attempts (last: $class)."
        exit 4
    }

    if ($s.type -eq 'probe-test') {
        $null = Update-Schedule { param($x) $x.status = 'completed'; $x.completedAt = (Get-Date).ToString('o') }
        Send-Office $s.officeTaskId "Scheduler test $ScheduleId fired at $(Get-Date -Format 'HH:mm:ss'): probe ready, guards OK (no resume in test mode)."
        Write-Log 'done: probe-test completed'
        exit 0
    }

    # Resume the saved session in place (no --fork-session).
    $null = Update-Schedule { param($x) $x.status = 'running'; $x.startedAt = (Get-Date).ToString('o') }
    Send-Office $s.officeTaskId "Scheduler ${ScheduleId}: resuming Claude Code session $($s.sessionId) (agent $($s.agentId))."
    Write-Log "resume: session=$($s.sessionId) cwd=$($s.cwd) mode=$($s.permissionMode)"
    # resumeMode 'fresh' starts a new session from the checkpoint prompt instead of replaying a long
    # transcript. Measured 2026-12-11: resuming the 60 MB session cost ~235k context tokens per call.
    $cliArgs = @('-p', $s.prompt, '--permission-mode', $s.permissionMode)
    if ($s.resumeMode -ne 'fresh') { $cliArgs += @('--resume', $s.sessionId) }
    $run = Invoke-Claude $cliArgs $s.cwd 0
    $runClass = Get-FailureClass $run.exit $run.text
    Write-Log "resume: exit=$($run.exit) class=$runClass output=$($run.file)"
    if ($runClass -eq 'ready') {
        $null = Update-Schedule { param($x) $x.status = 'completed'; $x.completedAt = (Get-Date).ToString('o') }
    } else {
        # A quota hit mid-run is retried; anything else stops here for a human.
        $retryable = $runClass -in @('quota', 'network') -and $attempt -lt [int]$s.retry.maxAttempts
        $null = Update-Schedule { param($x) $x.status = $(if ($retryable) { 'waiting-retry' } else { "failed-$runClass" }); $x.lastError = $runClass }
        if ($retryable) { Register-Retry $s $attempt }
    }
    Send-Office $s.officeTaskId "Scheduler ${ScheduleId}: resume ended ($runClass, exit $($run.exit))."
} catch {
    Write-Log "error: $($_.Exception.Message)"
    try { $null = Update-Schedule { param($x) $x.status = 'failed-process'; $x.lastError = $_.Exception.Message } } catch {}
    exit 1
} finally {
    Remove-Item -Force $lock -ErrorAction SilentlyContinue
    Write-Log 'end'
}
