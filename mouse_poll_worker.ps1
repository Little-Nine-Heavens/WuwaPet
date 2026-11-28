param(
  [int]$ParentPid = 0
)

# Global input worker - FALLBACK polling-only version.
# The primary worker is input_hook_worker.exe (native WH_MOUSE_LL/WH_KEYBOARD_LL
# hooks + polling). This script is used only when the exe is missing (e.g. a
# fresh dev checkout that has not been compiled yet).
# PowerShell Add-Type hook callbacks proved unstable (0xC0000409 fail-fast in
# a crash loop), so this fallback keeps the pure GetAsyncKeyState polling
# design that ran stably for years.
# One line per edge on stdout:
#   PRESS|RELEASE left|right X Y   - screen physical pixels
#   KEYPRESS|KEYRELEASE <name>     - stable key names (a-z 0-9 F1-F12 ...)
# READY once, TICK x3 at startup, STAT counters every 5 s (diagnostics).
# ASCII only (Windows PowerShell 5.1 reads BOM-less files as ANSI).

Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public class GM {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int v);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out GP p);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GetStdHandle(int nStdHandle);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool WriteFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToWrite, out uint lpNumberOfBytesWritten, IntPtr lpOverlapped);
  public struct GP { public int X; public int Y; }

  static IntPtr _out = IntPtr.Zero;
  public static void Emit(string line) {
    try {
      if (_out == IntPtr.Zero) _out = GetStdHandle(-11);
      byte[] buf = Encoding.ASCII.GetBytes(line + "\n");
      uint written;
      WriteFile(_out, buf, (uint)buf.Length, out written, IntPtr.Zero);
    } catch { }
  }

  public static string KeyName(int vk) {
    if (vk >= 65 && vk <= 90) return ((char)(vk - 65 + 97)).ToString();
    if (vk >= 48 && vk <= 57) return ((char)vk).ToString();
    if (vk >= 112 && vk <= 123) return "F" + (vk - 111);
    switch (vk) {
      case 32: return " ";
      case 13: return "Enter";
      case 27: return "Escape";
      case 9: return "Tab";
      case 8: return "Backspace";
      case 46: return "Delete";
      case 45: return "Insert";
      case 37: return "ArrowLeft";
      case 38: return "ArrowUp";
      case 39: return "ArrowRight";
      case 40: return "ArrowDown";
      case 16: case 160: case 161: return "Shift";
      case 17: case 162: case 163: return "Control";
      case 18: case 164: case 165: return "Alt";
      case 91: case 92: return "Meta";
      case 20: return "CapsLock";
      case 144: return "NumLock";
      case 145: return "ScrollLock";
      case 44: return "PrintScreen";
      case 19: return "Pause";
      case 33: return "PageUp";
      case 34: return "PageDown";
      case 36: return "Home";
      case 35: return "End";
      case 93: return "ContextMenu";
      default: return "VK" + vk.ToString("X2");
    }
  }
}
'@

# Pre-flight check: exit immediately if parent process is already dead
if ($ParentPid -gt 0) {
  try {
    $parent = [System.Diagnostics.Process]::GetProcessById($ParentPid)
    if ($parent.HasExited) { exit 0 }
  } catch {
    exit 0
  }
}

$leftPrev = $false
$rightPrev = $false
$keyPrev = New-Object 'bool[]' 256
for ($i = 0; $i -lt 256; $i++) {
  $keyPrev[$i] = (([GM]::GetAsyncKeyState($i) -band 0x8000) -ne 0)
}
$gp = New-Object 'GM+GP'
$tick = 0
$stat = 0
$statAt = [Environment]::TickCount
$pollEdges = 0

try {
  [GM]::Emit("READY")
} catch {
  exit 0
}

while ($true) {
  try {
    $left = (([GM]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0)
    $right = (([GM]::GetAsyncKeyState(0x02) -band 0x8000) -ne 0)
    [GM]::GetCursorPos([ref]$gp) | Out-Null

    if ($left -and -not $leftPrev) { [GM]::Emit("PRESS left $($gp.X) $($gp.Y)"); $pollEdges++ }
    if (-not $left -and $leftPrev) { [GM]::Emit("RELEASE left $($gp.X) $($gp.Y)"); $pollEdges++ }
    if ($right -and -not $rightPrev) { [GM]::Emit("PRESS right $($gp.X) $($gp.Y)"); $pollEdges++ }
    if (-not $right -and $rightPrev) { [GM]::Emit("RELEASE right $($gp.X) $($gp.Y)"); $pollEdges++ }
    $leftPrev = $left
    $rightPrev = $right

    if (($tick % 2) -eq 0) {
      for ($vk = 8; $vk -lt 256; $vk++) {
        if ($vk -eq 1 -or $vk -eq 2) { continue }
        $down = (([GM]::GetAsyncKeyState($vk) -band 0x8000) -ne 0)
        if ($down -ne $keyPrev[$vk]) {
          $keyPrev[$vk] = $down
          $name = [GM]::KeyName($vk)
          if ($down) { [GM]::Emit("KEYPRESS $name") } else { [GM]::Emit("KEYRELEASE $name") }
        }
      }
    }

    $tick = $tick + 1
    if ($tick -le 3) {
      [GM]::Emit("TICK $tick left=$left right=$right x=$($gp.X) y=$($gp.Y)")
    }
    $now = [Environment]::TickCount
    if (($now - $statAt) -ge 5000) {
      $statAt = $now
      [GM]::Emit("STAT cbMouse=0 cbKey=0 poll=$pollEdges")
    }
  } catch {
    exit 0
  }

  if ($tick % 80 -eq 0) {
    if ($ParentPid -gt 0) {
      try {
        $p = [System.Diagnostics.Process]::GetProcessById($ParentPid)
        if ($p.HasExited) { exit 0 }
      } catch {
        exit 0
      }
    }
  }

  Start-Sleep -Milliseconds 12
}
