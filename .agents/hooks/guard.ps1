$ErrorActionPreference = 'Stop'

try {
    $raw = [Console]::In.ReadToEnd()
    if ([string]::IsNullOrWhiteSpace($raw)) {
        Write-Output '{"decision":"allow"}'
        exit 0
    }
    $payload = $raw | ConvertFrom-Json
    $toolName = ''
    if ($payload.toolCall -and $payload.toolCall.name) {
        $toolName = [string]$payload.toolCall.name
    }
    $argsObj = $null
    if ($payload.toolCall -and $payload.toolCall.args) {
        $argsObj = $payload.toolCall.args
    }
    $lastUserInput = ''
    if ($payload.lastUserInput) {
        $lastUserInput = [string]$payload.lastUserInput
    }

    function Emit-Result([string]$decision, [string]$reason) {
        $obj = @{ decision = $decision }
        if ($reason) {
            $obj.reason = $reason
        }
        Write-Output ($obj | ConvertTo-Json -Compress)
        exit 0
    }

    # Guard 1: Protect closed-source target binary and root .gitignore on file writes/edits
    if ($toolName -eq 'write_file' -or $toolName -eq 'edit_file') {
        $path = ''
        if ($argsObj -and $argsObj.Path) {
            $path = ([string]$argsObj.Path).Replace('/', '\').ToLowerInvariant()
        }
        if ($path -like '*\appdata\local\pixwit\pixwit.exe') {
            Emit-Result 'deny' 'Hard Guard: Never modify or overwrite the closed-source target binary AppData\Local\PixWit\PixWit.exe.'
        }
        if ($path -match '[\\/]pixwit_2开[\\/]\.gitignore$') {
            Emit-Result 'deny' 'Hard Guard: Never modify or overwrite root .gitignore (.openbitfun/ entries) unless explicitly requested.'
        }
    }

    # Guard 2: Inspect shell commands for protected targets or unrequested GUI launches
    if ($toolName -eq 'run_command') {
        $cmd = ''
        if ($argsObj -and $argsObj.CommandLine) {
            $cmd = [string]$argsObj.CommandLine
        }
        $cmdLower = $cmd.ToLowerInvariant()

        $mutatesTarget = ($cmdLower -like '*appdata\local\pixwit\pixwit.exe*') -and (
            $cmdLower -match '\b(remove-item|del|rm|copy-item|move-item|set-content|out-file|ren|rename-item|cp|mv)\b'
        )
        if ($mutatesTarget) {
            Emit-Result 'deny' 'Hard Guard: Command attempts to delete or overwrite AppData\Local\PixWit\PixWit.exe.'
        }

        $mutatesGitignore = ($cmdLower -match '\.gitignore') -and (
            $cmdLower -match '\b(git\s+(add|checkout|restore|reset|rm)|set-content|remove-item|del|out-file)\b'
        )
        if ($mutatesGitignore) {
            Emit-Result 'deny' 'Hard Guard: Command attempts to stage, revert, or modify root .gitignore.'
        }

        $launchesGui = ($cmdLower -match '\bnsh\s+run\b') -or (
            ($cmdLower -match '\bpixwit\.exe\b') -and ($cmdLower -match '\b(start-process|&)\b')
        )
        if ($launchesGui) {
            $userRequestedLaunch = $lastUserInput -match '(打开|运行|启动|看看|实测|试一下|重新启动|nsh\s+run|^是的$|批准启动)'
            if (-not $userRequestedLaunch) {
                Emit-Result 'ask' 'Hard Guard: Launching desktop GUI (nsh run / PixWit.exe) without explicit user request requires confirmation.'
            }
        }
    }

    Emit-Result 'allow' ''
} catch {
    Write-Output '{"decision":"allow"}'
    exit 0
}
