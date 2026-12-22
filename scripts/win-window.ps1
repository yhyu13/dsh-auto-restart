param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('capture', 'restore')]
  [string]$Mode,
  [int]$ProcessId = 0,
  [string]$ProcessIds = '',
  [string]$SnapshotBase64 = '',
  [string]$ExpectedPath = '',
  [long]$MinStartMs = 0,
  [long]$MaxStartMs = 0,
  [int]$TimeoutMs = 30000,
  [int]$PollMs = 250,
  [int]$SettleMs = 15000
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class DshWindowInfo {
  public IntPtr Hwnd;
  public uint ProcId;
  public string Title;
  public int Left, Top, Right, Bottom;
  public int NormalLeft, NormalTop, NormalRight, NormalBottom;
  public int ShowCmd;
  public int PlacementFlags;
  public long Area;
}

public static class DshWinWindow {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint procId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT p);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(uint dwProcessId);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
    public int length, flags, showCmd;
    public POINT ptMinPosition, ptMaxPosition;
    public RECT rcNormalPosition;
  }

  public static DshWindowInfo[] List(uint[] pids) {
    List<DshWindowInfo> found = new List<DshWindowInfo>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      uint ownerPid;
      GetWindowThreadProcessId(h, out ownerPid);
      if (Array.IndexOf(pids, ownerPid) < 0) return true;
      int len = GetWindowTextLength(h);
      if (len <= 0) return true;
      StringBuilder sb = new StringBuilder(len + 2);
      GetWindowText(h, sb, sb.Capacity);
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      WINDOWPLACEMENT wp = new WINDOWPLACEMENT();
      wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
      GetWindowPlacement(h, ref wp);
      long w = r.Right - r.Left;
      long hgt = r.Bottom - r.Top;
      if (wp.showCmd == 2 || wp.showCmd == 6) {
        w = wp.rcNormalPosition.Right - wp.rcNormalPosition.Left;
        hgt = wp.rcNormalPosition.Bottom - wp.rcNormalPosition.Top;
      }
      if (w < 100 || hgt < 100) return true;
      DshWindowInfo info = new DshWindowInfo();
      info.Hwnd = h; info.ProcId = ownerPid; info.Title = sb.ToString();
      info.Left = r.Left; info.Top = r.Top; info.Right = r.Right; info.Bottom = r.Bottom;
      info.NormalLeft = wp.rcNormalPosition.Left; info.NormalTop = wp.rcNormalPosition.Top;
      info.NormalRight = wp.rcNormalPosition.Right; info.NormalBottom = wp.rcNormalPosition.Bottom;
      info.ShowCmd = wp.showCmd; info.PlacementFlags = wp.flags; info.Area = w * hgt;
      found.Add(info);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }

  public static DshWindowInfo Best(uint[] pids) {
    DshWindowInfo best = null;
    int bestScore = -1;
    foreach (DshWindowInfo w in List(pids)) {
      int score = (pids.Length > 0 && w.ProcId == pids[0]) ? 1 : 0;
      if (best == null || score > bestScore || (score == bestScore && w.Area > best.Area)) { best = w; bestScore = score; }
    }
    return best;
  }

  public static DshWindowInfo Info(IntPtr h) {
    WINDOWPLACEMENT wp = new WINDOWPLACEMENT();
    wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
    GetWindowPlacement(h, ref wp);
    RECT r;
    GetWindowRect(h, out r);
    DshWindowInfo info = new DshWindowInfo();
    info.Hwnd = h; info.Left = r.Left; info.Top = r.Top; info.Right = r.Right; info.Bottom = r.Bottom;
    info.NormalLeft = wp.rcNormalPosition.Left; info.NormalTop = wp.rcNormalPosition.Top;
    info.NormalRight = wp.rcNormalPosition.Right; info.NormalBottom = wp.rcNormalPosition.Bottom;
    info.ShowCmd = wp.showCmd; info.PlacementFlags = wp.flags; info.Area = (long)(r.Right - r.Left) * (r.Bottom - r.Top);
    return info;
  }

  public static bool ApplyPlacement(IntPtr hwnd, int left, int top, int right, int bottom, bool maximized) {
    WINDOWPLACEMENT wp = new WINDOWPLACEMENT();
    wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
    wp.flags = 0;
    wp.showCmd = maximized ? 3 : 9;
    wp.rcNormalPosition.Left = left; wp.rcNormalPosition.Top = top;
    wp.rcNormalPosition.Right = right; wp.rcNormalPosition.Bottom = bottom;
    return SetWindowPlacement(hwnd, ref wp);
  }

  public static string Focus(IntPtr hwnd) {
    if (hwnd == IntPtr.Zero) return "";
    if (GetForegroundWindow() == hwnd) return "AlreadyForeground";
    if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
    ShowWindow(hwnd, 5);
    SetForegroundWindow(hwnd);
    if (GetForegroundWindow() == hwnd) return "SetForegroundWindow";
    uint ignored;
    uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out ignored);
    uint targetThread = GetWindowThreadProcessId(hwnd, out ignored);
    uint current = GetCurrentThreadId();
    bool attachedFg = fgThread != 0 && fgThread != current && AttachThreadInput(current, fgThread, true);
    bool attachedTarget = targetThread != 0 && targetThread != current && targetThread != fgThread && AttachThreadInput(current, targetThread, true);
    try {
      BringWindowToTop(hwnd);
      SetForegroundWindow(hwnd);
      SetFocus(hwnd);
    } finally {
      if (attachedTarget) AttachThreadInput(current, targetThread, false);
      if (attachedFg) AttachThreadInput(current, fgThread, false);
    }
    if (GetForegroundWindow() == hwnd) return "AttachThreadInput+SetForegroundWindow";
    AllowSetForegroundWindow(0xFFFFFFFF);
    SetForegroundWindow(hwnd);
    if (GetForegroundWindow() == hwnd) return "AllowSetForegroundWindow+SetForegroundWindow";
    SwitchToThisWindow(hwnd, true);
    if (GetForegroundWindow() == hwnd) return "SwitchToThisWindow";
    keybd_event(0x12, 0, 0, UIntPtr.Zero);
    try { SetForegroundWindow(hwnd); }
    finally { keybd_event(0x12, 0, 2, UIntPtr.Zero); }
    if (GetForegroundWindow() == hwnd) return "AltKeyUnlock+SetForegroundWindow";
    return "";
  }
}
"@

function Write-Json($obj) { $obj | ConvertTo-Json -Compress -Depth 6 }

if ($Mode -eq 'capture') {
  try {
    if ($ProcessId -le 0) { Write-Json ([ordered]@{ ok = $false; error = 'INVALID_PID' }); exit 0 }
    $w = [DshWinWindow]::Best([uint32[]]@([uint32]$ProcessId))
    if ($null -eq $w) { Write-Json ([ordered]@{ ok = $false; pid = $ProcessId; error = 'WINDOW_NOT_FOUND' }); exit 0 }
    $capturedAt = (Get-Date).ToUniversalTime().ToString('o')
    Write-Json ([ordered]@{
      ok = $true
      schema = 'dsh-auto-restart.window.v1'
      pid = [int]$w.ProcId
      hwnd = ('0x{0:X}' -f $w.Hwnd.ToInt64())
      title = $w.Title
      rect = [ordered]@{ left = $w.Left; top = $w.Top; right = $w.Right; bottom = $w.Bottom }
      normalRect = [ordered]@{ left = $w.NormalLeft; top = $w.NormalTop; right = $w.NormalRight; bottom = $w.NormalBottom }
      showCmd = $w.ShowCmd
      visible = [bool][DshWinWindow]::IsWindowVisible($w.Hwnd)
      placementFlags = $w.PlacementFlags
      maximized = [bool]($w.ShowCmd -eq 3)
      minimized = [bool](($w.ShowCmd -eq 2) -or ($w.ShowCmd -eq 6))
      restoreToMaximized = [bool](($w.PlacementFlags -band 2) -ne 0)
      capturedAt = $capturedAt
    })
  } catch {
    Write-Json ([ordered]@{ ok = $false; pid = $ProcessId; error = ('CAPTURE_ERROR: ' + $_.Exception.Message) })
  }
  exit 0
}

try {
  $targetPids = @()
  if ($ProcessIds) { $targetPids = @($ProcessIds.Split(',') | ForEach-Object { [int]($_.Trim()) } | Where-Object { $_ -gt 0 }) }
  elseif ($ProcessId -gt 0) { $targetPids = @([int]$ProcessId) }
  if ($targetPids.Count -eq 0) { Write-Json ([ordered]@{ ok = $false; error = 'INVALID_PID' }); exit 0 }
  $snap = $null
  if ($SnapshotBase64) {
    $raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($SnapshotBase64))
    $snap = $raw | ConvertFrom-Json
  }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $attempts = 0
  $w = $null
  while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
    $attempts++
    $w = [DshWinWindow]::Best([uint32[]]$targetPids)
    if ($null -ne $w) { break }
    Start-Sleep -Milliseconds $PollMs
  }
  if ($null -eq $w) {
    Write-Json ([ordered]@{ ok = $false; focusOk = $false; placementAttempted = $false; placementOk = $false; error = 'WINDOW_NOT_FOUND'; attempts = $attempts; waitedMs = [int]$sw.ElapsedMilliseconds })
    exit 0
  }
  $proc = Get-Process -Id $w.ProcId -ErrorAction SilentlyContinue
  if ($null -eq $proc) {
    Write-Json ([ordered]@{ ok = $false; focusOk = $false; placementAttempted = $false; placementOk = $false; error = 'PROCESS_NOT_FOUND'; pid = [int]$w.ProcId; attempts = $attempts; waitedMs = [int]$sw.ElapsedMilliseconds })
    exit 0
  }
  $procPath = ''
  try { $procPath = [string]$proc.Path } catch {}
  if ($ExpectedPath -and ((-not $procPath) -or ([System.IO.Path]::GetFullPath($procPath) -ine [System.IO.Path]::GetFullPath($ExpectedPath)))) {
    Write-Json ([ordered]@{ ok = $false; focusOk = $false; placementAttempted = $false; placementOk = $false; error = 'PROCESS_PATH_MISMATCH'; pid = [int]$w.ProcId; attempts = $attempts; waitedMs = [int]$sw.ElapsedMilliseconds })
    exit 0
  }
  $startMs = 0
  try { $startMs = ([DateTimeOffset]$proc.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch {}
  if ($MinStartMs -gt 0 -and ($startMs -le 0 -or $startMs -lt ($MinStartMs - 5000))) {
    Write-Json ([ordered]@{ ok = $false; focusOk = $false; placementAttempted = $false; placementOk = $false; error = 'PROCESS_START_TIME_MISMATCH'; pid = [int]$w.ProcId; attempts = $attempts; waitedMs = [int]$sw.ElapsedMilliseconds })
    exit 0
  }
  if ($MaxStartMs -gt 0 -and ($startMs -le 0 -or $startMs -gt $MaxStartMs)) {
    Write-Json ([ordered]@{ ok = $false; focusOk = $false; placementAttempted = $false; placementOk = $false; error = 'PROCESS_START_TIME_MISMATCH'; pid = [int]$w.ProcId; attempts = $attempts; waitedMs = [int]$sw.ElapsedMilliseconds })
    exit 0
  }
  [void][DshWinWindow]::ShowWindow($w.Hwnd, 5)
  $placementAttempted = $false
  $placementOk = $false
  $placementMethod = 'none'
  if ($null -ne $snap -and $null -ne $snap.normalRect) {
    $nr = $snap.normalRect
    $rectOk = $false
    try { $rectOk = ([int64]$nr.right -gt [int64]$nr.left) -and ([int64]$nr.bottom -gt [int64]$nr.top) -and ([Math]::Abs([int64]$nr.left) -le 1000000) -and ([Math]::Abs([int64]$nr.top) -le 1000000) -and ([Math]::Abs([int64]$nr.right) -le 1000000) -and ([Math]::Abs([int64]$nr.bottom) -le 1000000) } catch { $rectOk = $false }
    if (-not $rectOk) { Write-Json ([ordered]@{ ok = $false; focusOk = $false; placementAttempted = $false; placementOk = $false; error = 'INVALID_SNAPSHOT_RECT'; attempts = $attempts; waitedMs = [int]$sw.ElapsedMilliseconds }); exit 0 }
    $placementAttempted = $true
    $goMax = [bool]$snap.maximized
    if ($snap.restoreToMaximized -eq $true) { $goMax = $true }
    $placementOk = [DshWinWindow]::ApplyPlacement($w.Hwnd, [int]$nr.left, [int]$nr.top, [int]$nr.right, [int]$nr.bottom, $goMax)
    if ($placementOk) { $placementMethod = 'SetWindowPlacement' }
  }
  $focusMethod = [DshWinWindow]::Focus($w.Hwnd)
  $stabilizeCount = 0
  $settle = [Diagnostics.Stopwatch]::StartNew()
  while ($settle.ElapsedMilliseconds -lt $SettleMs) {
    Start-Sleep -Milliseconds 400
    if (-not [DshWinWindow]::IsWindowVisible($w.Hwnd)) {
      $stabilizeCount++
      [void][DshWinWindow]::ShowWindow($w.Hwnd, 5)
      if ($placementAttempted) {
        [void][DshWinWindow]::ApplyPlacement($w.Hwnd, [int]$nr.left, [int]$nr.top, [int]$nr.right, [int]$nr.bottom, $goMax)
      }
      $focusMethod = [DshWinWindow]::Focus($w.Hwnd)
    }
  }
  $fg = [DshWinWindow]::GetForegroundWindow()
  $focusOk = ($fg -eq $w.Hwnd)
  $after = [DshWinWindow]::Info($w.Hwnd)
  $vx = [DshWinWindow]::GetSystemMetrics(76); $vy = [DshWinWindow]::GetSystemMetrics(77)
  $vw = [DshWinWindow]::GetSystemMetrics(78); $vh = [DshWinWindow]::GetSystemMetrics(79)
  $onScreen = ($after.Right -gt $vx) -and ($after.Left -lt ($vx + $vw)) -and ($after.Bottom -gt $vy) -and ($after.Top -lt ($vy + $vh))
  $finalVisible = [bool][DshWinWindow]::IsWindowVisible($w.Hwnd)
  $overall = $focusOk -and ((-not $placementAttempted) -or $placementOk) -and $finalVisible -and $onScreen
  $err = $null
  if (-not $onScreen) { $err = 'OUT_OF_SCREEN' }
  elseif (-not $finalVisible) { $err = 'NOT_VISIBLE' }
  elseif (-not $focusOk) { $err = 'NOT_FOCUSED' }
  elseif (-not $placementOk -and $placementAttempted) { $err = 'PLACEMENT_FAILED' }
  Write-Json ([ordered]@{
    ok = [bool]$overall
    pid = [int]$w.ProcId
    hwnd = ('0x{0:X}' -f $w.Hwnd.ToInt64())
    title = $w.Title
    focusOk = [bool]$focusOk
    placementAttempted = [bool]$placementAttempted
    placementOk = [bool]$placementOk
    placementMethod = $placementMethod
    method = $focusMethod
    error = $err
    attempts = $attempts
    waitedMs = [int]$sw.ElapsedMilliseconds
    stabilizeCount = $stabilizeCount
    rect = [ordered]@{ left = $after.Left; top = $after.Top; right = $after.Right; bottom = $after.Bottom }
    normalRect = [ordered]@{ left = $after.NormalLeft; top = $after.NormalTop; right = $after.NormalRight; bottom = $after.NormalBottom }
    showCmd = $after.ShowCmd
    visible = [bool][DshWinWindow]::IsWindowVisible($w.Hwnd)
    onScreen = [bool]$onScreen
    placementFlags = $after.PlacementFlags
    maximized = [bool]($after.ShowCmd -eq 3)
    minimized = [bool](($after.ShowCmd -eq 2) -or ($after.ShowCmd -eq 6))
    restoreToMaximized = [bool](($after.PlacementFlags -band 2) -ne 0)
  })
} catch {
  Write-Json ([ordered]@{ ok = $false; error = ('RESTORE_ERROR: ' + $_.Exception.Message) })
}
exit 0
