# Waits for a window to appear and minimizes it, so apps launched "in the
# background" don't steal the screen. Match by process name and/or a piece of
# the window title.
param([string]$Process = '', [string]$Title = '', [int]$TimeoutSec = 30)

Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class AwWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
  public static List<IntPtr> Find(string title, HashSet<uint> pids) {
    var found = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      var t = sb.ToString();
      if (t.Length == 0) return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if ((title.Length == 0 || t.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0) && (pids == null || pids.Contains(pid))) found.Add(h);
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@

$deadline = (Get-Date).AddSeconds($TimeoutSec)
while ((Get-Date) -lt $deadline) {
  $pids = $null
  if ($Process) {
    $pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
    Get-Process -Name $Process -ErrorAction SilentlyContinue | ForEach-Object { [void]$pids.Add([uint32]$_.Id) }
    if ($pids.Count -eq 0) { Start-Sleep -Milliseconds 400; continue }
  }
  if ([AwWin]::Find($Title, $pids).Count -gt 0) {
    # Give the app a moment to finish showing itself, then minimize everything it opened.
    Start-Sleep -Milliseconds 1500
    foreach ($h in [AwWin]::Find($Title, $pids)) { [void][AwWin]::ShowWindowAsync($h, 6) }
    exit 0
  }
  Start-Sleep -Milliseconds 400
}
exit 1
