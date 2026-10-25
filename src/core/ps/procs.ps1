# Streams a process snapshot every few seconds for the resource monitor.
# Each snapshot is CSV lines "pid,ppid,cpuMs,memMB,name" followed by "--end--".
# One long-lived PowerShell is far cheaper than starting one per sample.
param([int]$IntervalMs = 2000)

$ErrorActionPreference = 'SilentlyContinue'
while ($true) {
  $sb = New-Object System.Text.StringBuilder
  foreach ($p in Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, KernelModeTime, UserModeTime, WorkingSetSize) {
    $cpu = [int64](($p.KernelModeTime + $p.UserModeTime) / 10000)
    $mem = [int64]($p.WorkingSetSize / 1MB)
    [void]$sb.Append("$($p.ProcessId),$($p.ParentProcessId),$cpu,$mem,$($p.Name)`n")
  }
  [void]$sb.Append("--end--`n")
  [Console]::Out.Write($sb.ToString())
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds $IntervalMs
}
