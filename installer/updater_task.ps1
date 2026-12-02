param(
    [Parameter(Mandatory = $true)][string]$TaskName,
    [Parameter(Mandatory = $true)][string]$Exe,
    [Parameter(Mandatory = $true)][string]$Dir
)

$ErrorActionPreference = 'Stop'
$log = Join-Path $Dir 'logs\updater-task.log'

try {
    # O utilizador interativo e o que usa a recepcao. Se o setup estiver a
    # correr sem sessao interativa, usa a identidade elevada atual.
    $user = (Get-CimInstance Win32_ComputerSystem).UserName
    if (-not $user) {
        $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    }

    # Uma instalacao/atualizacao anterior pode ter a tarefa em execucao.
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}

    $action = New-ScheduledTaskAction -Execute $Exe -Argument '--daemon' -WorkingDirectory $Dir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
        -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
        -Principal $principal -Settings $settings -Force | Out-Null

    "ok user=$user task=$TaskName exe=$Exe" | Set-Content -Encoding UTF8 $log
    exit 0
} catch {
    "ERRO: $($_.Exception.Message)" | Set-Content -Encoding UTF8 $log
    exit 1
}
