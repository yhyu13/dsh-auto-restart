# Reports how long since the last keyboard or mouse input in this Windows session.
# Output: INPUT_IDLE_MS=<non-negative integer>. Exit 1 when the OS gives no input info.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DshAutoRestartLastInput {
    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("kernel32.dll")]
    private static extern uint GetTickCount();
    public static long GetIdleMs() {
        LASTINPUTINFO info = new LASTINPUTINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref info)) return -1;
        uint now = GetTickCount();
        return (long)(uint)(now - info.dwTime);
    }
}
'@
$idle = [DshAutoRestartLastInput]::GetIdleMs()
if ($idle -lt 0) { Write-Error 'NO_INPUT_INFO'; exit 1 }
Write-Output ('INPUT_IDLE_MS=' + $idle)
