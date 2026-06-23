param(
    [Parameter(Mandatory = $true)]
    [string]$Task,

    [string]$WorkDir = (Get-Location).Path,
    [string]$HandoffDir = ".opencode-handoffs",
    [string]$Model = "",
    [int]$TimeoutSeconds = 0,
    [string]$PermissionResponseFile = "",
    [switch]$UseUserConfig,
    [switch]$PrintSummary
)

$ErrorActionPreference = "Stop"

$resolvedWorkDir = (Resolve-Path -LiteralPath $WorkDir).Path

if ($env:OPENCODE_HANDOFF_DIR) {
    $HandoffDir = $env:OPENCODE_HANDOFF_DIR
}

if ($env:OPENCODE_MODEL -and -not $Model) {
    $Model = $env:OPENCODE_MODEL
}

if (-not $Model) {
    $Model = if ($env:OPENCODE_DEFAULT_MODEL) { $env:OPENCODE_DEFAULT_MODEL } else { "opencode-go/qwen3.7-max" }
}

if ($env:OPENCODE_TIMEOUT_SECONDS -and $TimeoutSeconds -eq 0) {
    $TimeoutSeconds = [int]$env:OPENCODE_TIMEOUT_SECONDS
}

if ($env:OPENCODE_PERMISSION_RESPONSE_FILE -and -not $PermissionResponseFile) {
    $PermissionResponseFile = $env:OPENCODE_PERMISSION_RESPONSE_FILE
}

if ($env:OPENCODE_USE_USER_CONFIG -match "^(1|true|yes)$") {
    $UseUserConfig = $true
}

if ($Model -like "opencode-go/*") {
    $UseUserConfig = $true
}

if ([System.IO.Path]::IsPathRooted($HandoffDir)) {
    $resolvedHandoffRoot = $HandoffDir
} else {
    $resolvedHandoffRoot = Join-Path $resolvedWorkDir $HandoffDir
}
New-Item -ItemType Directory -Force -Path $resolvedHandoffRoot | Out-Null

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$runDir = Join-Path $resolvedHandoffRoot "run-$stamp-$PID"
New-Item -ItemType Directory -Force -Path $runDir | Out-Null

$summaryPath = Join-Path $runDir "summary.md"
$logPath = Join-Path $runDir "opencode.log"
$stdoutPath = Join-Path $runDir "opencode.stdout.log"
$stderrPath = Join-Path $runDir "opencode.stderr.log"
$promptPath = Join-Path $runDir "prompt.txt"
$permissionRequestPath = Join-Path $runDir "permission-request.md"
$statusPath = Join-Path $runDir "status.txt"

$handoffTask = @"
$Task

Handoff requirements:
- Write a concise markdown summary to this exact path: $summaryPath
- The summary path is also available in these environment variables: SUMMARY_PATH, OPENCODE_SUMMARY_PATH, OPENCODE_HANDOFF_SUMMARY_PATH.
- Start the summary with a single status line: Status: success, partial, failed, or permission-needed.
- Include: files modified, commands run, tests/checks performed, remaining issues.
- Do not include full diffs, install logs, or verbose command output in the summary.
- Keep raw details in your own output only; stdout/stderr are being redirected to a log.
- On Windows, do not append `2>&1` or other shell redirection to verification commands; the wrapper already captures stdout/stderr and PowerShell can convert native stderr into command errors.
- Stdout-only summaries are invalid. Before your final response, write the summary file at the exact path above.
- If a tool call, command, network access, filesystem access, or other action is blocked by permissions, do not keep retrying and do not dump the transcript. Instead:
  1. Write a concise permission request to this exact path: $permissionRequestPath
  2. Include the requested action or command, why it is needed, the affected paths/services, and the consequence of denial.
  3. Write the handoff summary with Status: permission-needed and stop.
  4. Wait for the orchestrator to rerun you with the permission response included in this prompt.
"@

if ($PermissionResponseFile) {
    $resolvedPermissionResponse = (Resolve-Path -LiteralPath $PermissionResponseFile).Path
    $handoffTask += @"

Orchestrator permission response:
$(Get-Content -LiteralPath $resolvedPermissionResponse -Raw)
"@
}

Set-Content -LiteralPath $promptPath -Value $handoffTask -Encoding UTF8

$opencodeName = if ($env:OPENCODE_BIN) { $env:OPENCODE_BIN } else { "opencode.cmd" }
$opencode = (Get-Command $opencodeName -ErrorAction Stop).Source
if ([System.IO.Path]::GetExtension($opencode) -in @(".cmd", ".bat")) {
    $shimDir = Split-Path -Parent $opencode
    $opencodeExe = Join-Path $shimDir "node_modules\opencode-ai\bin\opencode.exe"
    if (Test-Path -LiteralPath $opencodeExe) {
        $opencode = $opencodeExe
    }
}
$exitCode = 0
$previousSummaryPath = $env:SUMMARY_PATH
$previousOpencodeSummaryPath = $env:OPENCODE_SUMMARY_PATH
$previousOpencodeHandoffSummaryPath = $env:OPENCODE_HANDOFF_SUMMARY_PATH
$previousXdgConfigHome = $env:XDG_CONFIG_HOME
$previousXdgDataHome = $env:XDG_DATA_HOME
$previousXdgStateHome = $env:XDG_STATE_HOME
$env:SUMMARY_PATH = $summaryPath
$env:OPENCODE_SUMMARY_PATH = $summaryPath
$env:OPENCODE_HANDOFF_SUMMARY_PATH = $summaryPath
if (-not $UseUserConfig -and -not $env:XDG_CONFIG_HOME) {
    $env:XDG_CONFIG_HOME = Join-Path $runDir "xdg-config"
}
if (-not $UseUserConfig -and -not $env:XDG_DATA_HOME) {
    $env:XDG_DATA_HOME = Join-Path $runDir "xdg-data"
}
if (-not $UseUserConfig -and -not $env:XDG_STATE_HOME) {
    $env:XDG_STATE_HOME = Join-Path $runDir "xdg-state"
}
if (-not $UseUserConfig) {
    New-Item -ItemType Directory -Force -Path $env:XDG_CONFIG_HOME, $env:XDG_DATA_HOME, $env:XDG_STATE_HOME | Out-Null
}

function New-OpencodeProcessStartInfo {
    param(
        [string]$FilePath,
        [string[]]$ArgumentList,
        [string]$WorkingDirectory,
        [string]$SummaryFilePath
    )

    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $FilePath
    $startInfo.WorkingDirectory = $WorkingDirectory
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true

    $startInfo.Arguments = ($ArgumentList | ForEach-Object {
        if ($_ -notmatch '[\s"]') {
            $_
        } else {
            '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
        }
    }) -join " "

    return $startInfo
}

Push-Location $resolvedWorkDir
try {
    $args = @("run")
    if ($env:OPENCODE_PRINT_LOGS -ne "0") {
        $args = @("--print-logs") + $args
    }
    if ($Model) {
        $modelFlag = if ($env:OPENCODE_MODEL_FLAG) { $env:OPENCODE_MODEL_FLAG } else { "--model" }
        $args += @($modelFlag, $Model)
    }
    if ($env:OPENCODE_EXTRA_ARGS) {
        $args += $env:OPENCODE_EXTRA_ARGS.Split(" ", [System.StringSplitOptions]::RemoveEmptyEntries)
    }
    $args += $handoffTask
    if ($TimeoutSeconds -gt 0) {
        $processFile = $opencode
        $processArgs = $args
        $startInfo = New-OpencodeProcessStartInfo -FilePath $processFile -ArgumentList $processArgs -WorkingDirectory $resolvedWorkDir -SummaryFilePath $summaryPath
        $process = [System.Diagnostics.Process]::new()
        $process.StartInfo = $startInfo
        [void]$process.Start()
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
            try {
                $process.Kill($true)
            }
            catch {
                $process.Kill()
            }
            [void]$process.WaitForExit(5000)
            $exitCode = 124
        } else {
            $exitCode = $process.ExitCode
        }
        $stdoutText = if ($stdoutTask.Wait(5000)) { $stdoutTask.Result } else { "" }
        $stderrText = if ($stderrTask.Wait(5000)) { $stderrTask.Result } else { "" }
        Set-Content -LiteralPath $stdoutPath -Value $stdoutText -Encoding UTF8
        Set-Content -LiteralPath $stderrPath -Value $stderrText -Encoding UTF8
        Get-Content -LiteralPath $stdoutPath, $stderrPath -ErrorAction SilentlyContinue | Set-Content -LiteralPath $logPath -Encoding UTF8
    } else {
        $previousErrorActionPreference = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & $opencode @args *> $logPath
            $exitCode = $LASTEXITCODE
        }
        finally {
            $ErrorActionPreference = $previousErrorActionPreference
        }
    }
}
finally {
    Pop-Location
    $env:SUMMARY_PATH = $previousSummaryPath
    $env:OPENCODE_SUMMARY_PATH = $previousOpencodeSummaryPath
    $env:OPENCODE_HANDOFF_SUMMARY_PATH = $previousOpencodeHandoffSummaryPath
    $env:XDG_CONFIG_HOME = $previousXdgConfigHome
    $env:XDG_DATA_HOME = $previousXdgDataHome
    $env:XDG_STATE_HOME = $previousXdgStateHome
}

if ($null -eq $exitCode -or "$exitCode" -eq "") {
    $exitCode = 1
}

Set-Content -LiteralPath $statusPath -Value $exitCode -Encoding UTF8

if (-not (Test-Path -LiteralPath $summaryPath)) {
    $logSummary = $null
    $logTail = $null
    if (Test-Path -LiteralPath $logPath) {
        $logContent = Get-Content -LiteralPath $logPath -Raw -ErrorAction SilentlyContinue
        if ($logContent -match "(?s)(#{1,3}\s*Handoff Summary\b.*)") {
            $logSummary = $Matches[1].Trim()
        } elseif ($logContent) {
            $tailLength = [Math]::Min(5000, $logContent.Length)
            $logTail = $logContent.Substring($logContent.Length - $tailLength).Trim()
        }
    }

    if ($logSummary) {
        $summary = @"
# Opencode handoff

Status: partial

Opencode did not create the requested summary file, but the wrapper recovered a handoff summary from the captured log.

$logSummary

Debug artifacts:

- Prompt: $promptPath
- Full log: $logPath
- Status: $statusPath
"@
    } elseif ($exitCode -eq 124) {
        $summary = @"
# Opencode handoff

Status: failed

Opencode timed out after $TimeoutSeconds seconds and did not create the requested summary file.

The captured log may contain provider, network, or retry details. Read it only if debugging is needed:

- Full log: $logPath

Debug artifacts:

- Prompt: $promptPath
- Status: $statusPath
"@
    } elseif ($logTail) {
        $fallbackStatus = if ($exitCode -eq 0) { "partial" } else { "failed" }
        $summary = @"
# Opencode handoff

Status: $fallbackStatus

Opencode did not create the requested summary file. The wrapper recovered the final captured log segment for review.

Recovered log tail:

```text
$logTail
```

Debug artifacts:

- Prompt: $promptPath
- Full log: $logPath
- Status: $statusPath
"@
    } elseif (Test-Path -LiteralPath $permissionRequestPath) {
        $summary = @"
# Opencode handoff

Status: permission-needed

Opencode requested an orchestrator permission decision.

Permission request: $permissionRequestPath

Debug artifacts:

- Prompt: $promptPath
- Full log: $logPath
- Status: $statusPath
"@
    } elseif ($exitCode -eq 0) {
        $summary = @"
# Opencode handoff

Status: partial

Opencode exited successfully but did not create the requested summary file.

Debug artifacts:

- Prompt: $promptPath
- Full log: $logPath
- Status: $statusPath
"@
    } else {
        $summary = @"
# Opencode handoff

Status: failed

Opencode exited with code $exitCode and did not create the requested summary file.

Debug artifacts:

- Prompt: $promptPath
- Full log: $logPath
- Status: $statusPath
"@
    }
    Set-Content -LiteralPath $summaryPath -Value $summary -Encoding UTF8
}

Write-Output $summaryPath

if ($PrintSummary) {
    Write-Output ""
    Get-Content -LiteralPath $summaryPath -Raw
}

if ($exitCode -ne 0) {
    $summaryText = if (Test-Path -LiteralPath $summaryPath) {
        Get-Content -LiteralPath $summaryPath -Raw -ErrorAction SilentlyContinue
    } else {
        ""
    }

    $summaryReportsFailure = $summaryText -match "(?im)^Status:\s*(failed|permission-needed)\b"
    if (-not $summaryText -or $summaryReportsFailure) {
        throw "Opencode exited with code $exitCode. Summary: $summaryPath"
    }

    Write-Warning "Opencode exited with code $exitCode, but a non-failure summary was created: $summaryPath"
}
