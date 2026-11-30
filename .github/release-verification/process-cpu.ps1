param([Parameter(Mandatory)][int]$AppId)
$ErrorActionPreference = 'Stop'
$native = Get-Process -Id $AppId
if ($native.ProcessName -ne 'taskcalendar-plus') { throw 'Expected installed TaskCalendar+ process' }
$all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine)
$descendants = @($AppId)
for ($i = 0; $i -lt 8; $i++) {
  $next = @($all | Where-Object { $_.ParentProcessId -in $descendants -and $_.ProcessId -notin $descendants } | ForEach-Object { [int]$_.ProcessId })
  if ($next.Count -eq 0) { break }
  $descendants += $next
}
$at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$native.Refresh()
$timings = @(@{pid=$AppId;kind='native';cpuSeconds=$native.TotalProcessorTime.TotalSeconds})
foreach ($item in $all) {
  if ($item.ProcessId -notin $descendants -or $item.Name -ne 'msedgewebview2.exe') { continue }
  $kind = if ($item.CommandLine -match '(?:^|\s)--type=renderer(?:\s|$)') { 'renderer' }
    elseif ($item.CommandLine -match '(?:^|\s)--type=gpu-process(?:\s|$)') { 'gpu' } else { 'otherWebView2' }
  $child = Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue
  if ($null -ne $child) { $timings += @{pid=[int]$item.ProcessId;kind=$kind;cpuSeconds=$child.TotalProcessorTime.TotalSeconds} }
}
@{epochMs=$at;processes=$timings} | ConvertTo-Json -Compress -Depth 4
