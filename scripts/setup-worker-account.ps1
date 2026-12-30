#Requires -RunAsAdministrator
param(
    [string]$UserName = "blacksealworker",
    [string]$WorkDir = "C:\BlacksealWork",
    [string]$HostAddr = "",
    [string]$Code = "",
    [string]$Token = "",
    [string]$BinaryPath = "",
    [switch]$RotatePassword,
    [switch]$Remove
)

$ErrorActionPreference = "Stop"
$TaskName = "BlacksealWorker"
$ConfigDir = Join-Path $env:ProgramData "BlacksealWorker"
$TokenPath = Join-Path $ConfigDir "worker.token"
$WorkDirClean = $WorkDir.TrimEnd('\')
if (-not $WorkDirClean) {
    throw "WorkDir cannot be empty."
}

function New-WorkerPassword {
    $Upper = "ABCDEFGHJKLMNPQRSTUVWXYZ"
    $Lower = "abcdefghijkmnopqrstuvwxyz"
    $Digit = "23456789"
    $Symbol = "!#$%+-=?@"
    $All = $Upper + $Lower + $Digit + $Symbol
    $Rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        function Get-Pick([string]$Pool) {
            $Buf = New-Object byte[] 4
            $Rng.GetBytes($Buf)
            $Idx = [System.BitConverter]::ToUInt32($Buf, 0) % $Pool.Length
            return $Pool[$Idx]
        }
        $Chars = New-Object System.Collections.Generic.List[char]
        $Chars.Add((Get-Pick $Upper))
        $Chars.Add((Get-Pick $Lower))
        $Chars.Add((Get-Pick $Digit))
        $Chars.Add((Get-Pick $Symbol))
        while ($Chars.Count -lt 32) {
            $Chars.Add((Get-Pick $All))
        }
        for ($i = $Chars.Count - 1; $i -gt 0; $i--) {
            $Buf = New-Object byte[] 4
            $Rng.GetBytes($Buf)
            $j = [System.BitConverter]::ToUInt32($Buf, 0) % ($i + 1)
            $Tmp = $Chars[$i]
            $Chars[$i] = $Chars[$j]
            $Chars[$j] = $Tmp
        }
        return -join $Chars
    } finally {
        $Rng.Dispose()
    }
}

if ($Remove) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    if (Get-LocalUser -Name $UserName -ErrorAction SilentlyContinue) {
        Remove-LocalUser -Name $UserName
    }
    Write-Output "Removed user '$UserName' and task '$TaskName'. Work folder '$WorkDirClean' was kept."
    exit 0
}

if ($HostAddr -and ($HostAddr -notmatch '^[A-Za-z0-9.\-:\[\]]+$')) {
    throw "Invalid HostAddr format: '$HostAddr'. Expected host:port or IP:port."
}
if ($Code -and ($Code -notmatch '^[\d\-\s]{6,10}$')) {
    throw "Invalid Code format: '$Code'. Expected the 6-digit pairing code shown on the host computer."
}

if (-not $BinaryPath) {
    $Candidates = @(
        (Join-Path $PSScriptRoot "..\target\release\blackseal.exe"),
        (Join-Path $env:ProgramFiles "Blackseal\blackseal.exe")
    )
    foreach ($Candidate in $Candidates) {
        if (Test-Path $Candidate) {
            $BinaryPath = (Resolve-Path $Candidate).Path
            break
        }
    }
}

$ExistingUser = Get-LocalUser -Name $UserName -ErrorAction SilentlyContinue
$WillConfigureTask = [bool]($HostAddr -and ($Code -or $Token -or (Test-Path $TokenPath)) -and $BinaryPath -and (Test-Path $BinaryPath))
$NeedPassword = (-not $ExistingUser) -or $WillConfigureTask -or $RotatePassword
$PasswordPlain = ""

if ($NeedPassword) {
    $PasswordPlain = New-WorkerPassword
    $Password = ConvertTo-SecureString $PasswordPlain -AsPlainText -Force
    if (-not $ExistingUser) {
        New-LocalUser -Name $UserName -Password $Password -PasswordNeverExpires -UserMayNotChangePassword -Description "Low-privilege Blackseal compute worker" | Out-Null
        Add-LocalGroupMember -SID "S-1-5-32-545" -Member $UserName
    } else {
        Set-LocalUser -Name $UserName -Password $Password -PasswordNeverExpires $true
    }
} elseif ($ExistingUser) {
    Write-Output "Keeping existing password for '$UserName' so any existing scheduled task continues to run."
}

function Grant-BatchLogonRight {
    param([string]$AccountName)
    $Sid = (New-Object System.Security.Principal.NTAccount($env:COMPUTERNAME, $AccountName)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    $SidToken = "*$Sid"
    $TmpCfg = Join-Path $env:TEMP "bs-sec-$([guid]::NewGuid().ToString('N')).inf"
    $TmpDb = Join-Path $env:TEMP "bs-sec-$([guid]::NewGuid().ToString('N')).sdb"
    try {
        & secedit /export /cfg $TmpCfg /areas USER_RIGHTS /quiet | Out-Null
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $TmpCfg)) {
            throw "secedit export failed (exit $LASTEXITCODE)."
        }
        $Lines = @(Get-Content -LiteralPath $TmpCfg -Encoding Unicode)
        $Found = $false
        $Changed = $false
        for ($i = 0; $i -lt $Lines.Count; $i++) {
            if ($Lines[$i] -match '^\s*SeBatchLogonRight\s*=\s*(.*)$') {
                $Found = $true
                $Existing = $Matches[1].Trim()
                $Parts = @($Existing -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
                if ($Parts -notcontains $SidToken -and $Parts -notcontains $AccountName -and $Parts -notcontains "$env:COMPUTERNAME\$AccountName") {
                    $Parts += $SidToken
                    $Lines[$i] = "SeBatchLogonRight = $($Parts -join ',')"
                    $Changed = $true
                }
                break
            }
        }
        if (-not $Found) {
            $Out = New-Object System.Collections.Generic.List[string]
            $Inserted = $false
            foreach ($Line in $Lines) {
                $Out.Add($Line)
                if (-not $Inserted -and $Line -match '^\s*\[Privilege Rights\]\s*$') {
                    $Out.Add("SeBatchLogonRight = $SidToken")
                    $Inserted = $true
                }
            }
            if (-not $Inserted) {
                $Out.Add("[Privilege Rights]")
                $Out.Add("SeBatchLogonRight = $SidToken")
            }
            $Lines = $Out.ToArray()
            $Changed = $true
        }
        if ($Changed) {
            Set-Content -LiteralPath $TmpCfg -Value $Lines -Encoding Unicode
            & secedit /configure /db $TmpDb /cfg $TmpCfg /areas USER_RIGHTS /quiet | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "secedit configure failed (exit $LASTEXITCODE)."
            }
            Write-Output "Granted 'Log on as a batch job' right to '$AccountName'."
        }
    } finally {
        Remove-Item -LiteralPath $TmpCfg -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $TmpDb -Force -ErrorAction SilentlyContinue
    }
}

$Admins = Get-LocalGroupMember -SID "S-1-5-32-544" -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "*\$UserName" }
if ($Admins) {
    Remove-LocalGroupMember -SID "S-1-5-32-544" -Member $UserName
}

function Invoke-Icacls {
    param([string[]]$Arguments)
    $Output = & icacls @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) {
        $Detail = ($Output | Out-String).Trim()
        throw "icacls failed (exit $LASTEXITCODE) for [$($Arguments -join ' ')]: $Detail"
    }
    return $Output
}

New-Item -ItemType Directory -Force -Path $WorkDirClean | Out-Null
New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

Invoke-Icacls @($WorkDirClean, "/inheritance:r") | Out-Null
Invoke-Icacls @($WorkDirClean, "/grant", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "${UserName}:(OI)(CI)M") | Out-Null
Invoke-Icacls @($ConfigDir, "/inheritance:r") | Out-Null
Invoke-Icacls @($ConfigDir, "/grant", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "${UserName}:(OI)(CI)R") | Out-Null

if ($Code) {
    if (-not $HostAddr) {
        throw "Pass -HostAddr <host:48195> with -Code."
    }
    if (-not $BinaryPath -or -not (Test-Path $BinaryPath)) {
        throw "Could not find blackseal.exe. Run 'npm run update' first or pass -BinaryPath."
    }
    & $BinaryPath worker-pair $HostAddr $Code $TokenPath
    if ($LASTEXITCODE -ne 0) {
        throw "Pairing failed (exit $LASTEXITCODE)."
    }
    Invoke-Icacls @($TokenPath, "/inheritance:r") | Out-Null
    Invoke-Icacls @($TokenPath, "/grant", "*S-1-5-18:F", "*S-1-5-32-544:F", "${UserName}:R") | Out-Null
} elseif ($Token) {
    $CleanToken = $Token.Trim()
    if (-not $CleanToken.StartsWith("bsr_") -or $CleanToken.Length -lt 20) {
        throw "Invalid worker token. Expected a bsr_... token."
    }
    Set-Content -Path $TokenPath -Value $CleanToken -NoNewline -Encoding ascii
    Invoke-Icacls @($TokenPath, "/inheritance:r") | Out-Null
    Invoke-Icacls @($TokenPath, "/grant", "*S-1-5-18:F", "*S-1-5-32-544:F", "${UserName}:R") | Out-Null
}

if ($HostAddr -and (Test-Path $TokenPath) -and $BinaryPath -and (Test-Path $BinaryPath)) {
    if (-not $PasswordPlain) {
        throw "Password unavailable for task registration. Pass -RotatePassword or -Token with -HostAddr."
    }
    $TaskBinary = $BinaryPath
    if ($BinaryPath -match "(?i)\\Users\\|\\AppData\\") {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 300
        $TaskBinary = Join-Path $ConfigDir "blackseal.exe"
        Copy-Item -LiteralPath $BinaryPath -Destination $TaskBinary -Force
        Invoke-Icacls @($TaskBinary, "/inheritance:r") | Out-Null
        Invoke-Icacls @($TaskBinary, "/grant", "*S-1-5-18:F", "*S-1-5-32-544:F", "${UserName}:RX") | Out-Null
        Write-Output "Copied worker binary to '$TaskBinary' so '$UserName' stays isolated from your profile."
    }
    $StdioLog = Join-Path $WorkDirClean "worker-stdio.log"
    $Launcher = Join-Path $ConfigDir "run-worker.cmd"
    $LauncherLines = @(
        "@echo off",
        "set `"OPENSSL_ia32cap=`"",
        "echo [START %DATE% %TIME%] user=%USERNAME% >> `"$StdioLog`"",
        "`"$TaskBinary`" worker `"$HostAddr`" `"$TokenPath`" `"$WorkDirClean`" >> `"$StdioLog`" 2>&1",
        "set EC=%ERRORLEVEL%",
        "echo [EXIT %DATE% %TIME%] code=%EC% >> `"$StdioLog`"",
        "exit /b %EC%"
    )
    Set-Content -LiteralPath $Launcher -Value $LauncherLines -Encoding ascii
    Invoke-Icacls @($Launcher, "/inheritance:r") | Out-Null
    Invoke-Icacls @($Launcher, "/grant", "*S-1-5-18:F", "*S-1-5-32-544:F", "${UserName}:RX") | Out-Null
    if (Test-Path -LiteralPath $StdioLog) {
        Remove-Item -LiteralPath $StdioLog -Force -ErrorAction SilentlyContinue
    }
    $Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/d /c `"$Launcher`"" -WorkingDirectory $WorkDirClean
    $Trigger = New-ScheduledTaskTrigger -AtStartup
    $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
    Grant-BatchLogonRight -AccountName $UserName
    Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -User "$env:COMPUTERNAME\$UserName" -Password $PasswordPlain -RunLevel Limited -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 3
    $TaskInfo = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Output "Configured task '$TaskName' as non-admin user '$UserName' using '$TaskBinary' (LastTaskResult=$($TaskInfo.LastTaskResult))."
    $WorkerLog = Join-Path $WorkDirClean "worker.log"
    if ($TaskInfo.LastTaskResult -ne 267009 -and $TaskInfo.LastTaskResult -ne 0) {
        if (Test-Path -LiteralPath $StdioLog) {
            Write-Output "--- worker-stdio.log ---"
            Get-Content -LiteralPath $StdioLog -Tail 30 | ForEach-Object { Write-Output $_ }
        }
        if (Test-Path -LiteralPath $WorkerLog) {
            Write-Output "--- worker.log ---"
            Get-Content -LiteralPath $WorkerLog -Tail 30 | ForEach-Object { Write-Output $_ }
        }
        throw "BlacksealWorker exited immediately (LastTaskResult=$($TaskInfo.LastTaskResult)). See logs above."
    }
} else {
    Write-Output "Created/updated non-admin user '$UserName' and locked '$WorkDirClean'."
    Write-Output "Pass -HostAddr <host:48195> -Code <6-digit> to start the isolated background task."
}

$ProfileBlocked = $true
$OwnerAcl = (Invoke-Icacls @($env:USERPROFILE)) -join "`n"
$SharedReadPattern = "(?i)(" + [regex]::Escape($UserName) + "|BUILTIN\\Users|S-1-5-32-545|Authenticated Users|S-1-5-11|Everyone|S-1-1-0)"
if ($OwnerAcl -match $SharedReadPattern) {
    $ProfileBlocked = $false
}

Write-Output "Personal profile ($env:USERPROFILE) isolated from ${UserName}: $ProfileBlocked"
