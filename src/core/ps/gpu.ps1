# Streams graphics memory use for the resource monitor:
#   "total,<bytes>" once (largest adapter's dedicated memory), then
#   "used,<bytes>" every few seconds (dedicated memory in use, all adapters).
# Get-Counter -Continuous keeps the counter open, which is far cheaper than
# asking for a new sample each time (~2 s per cold query).
param([int]$IntervalSec = 3)

$ErrorActionPreference = 'SilentlyContinue'
$key = 'HKLM:\SYSTEM\ControlSet001\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0*'
$total = (Get-ItemProperty $key | ForEach-Object { [int64]$_.'HardwareInformation.qwMemorySize' } | Measure-Object -Maximum).Maximum
[Console]::Out.WriteLine("total,$([int64]$total)")
[Console]::Out.Flush()

Get-Counter '\GPU Adapter Memory(*)\Dedicated Usage' -SampleInterval $IntervalSec -Continuous | ForEach-Object {
  $used = ($_.CounterSamples | Measure-Object -Property CookedValue -Sum).Sum
  [Console]::Out.WriteLine("used,$([int64]$used)")
  [Console]::Out.Flush()
}
