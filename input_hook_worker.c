/* WuwaPet global input worker (native).
 * Equivalent of the official WH_MOUSE_LL / WH_KEYBOARD_LL capture path.
 *
 * Sources (both always on, cheap in native code):
 *   1. Low-level hooks - event driven, keeps seeing input while a game holds
 *      focus (matches the official Rust implementation).
 *   2. GetAsyncKeyState polling - covers machines where hook delivery is
 *      stripped or throttled.
 * Mouse edges from the two sources are cross-deduplicated within 40 ms so a
 * physical click is reported exactly once. Keyboard events are NOT deduped -
 * the frontend already dedupes key presses (Pr set) and double reporting is
 * harmless there.
 *
 * Output protocol, one line per event on stdout:
 *   PRESS|RELEASE left|right X Y   - screen physical pixels
 *   KEYPRESS|KEYRELEASE <name>     - stable key names (a-z 0-9 F1-F12 ...)
 *   READY                          - once after capture starts
 *   TICK <n> ...                   - first 3 iterations (diagnostics)
 *   STAT cbMouse=.. cbKey=.. ..    - every 5 s (diagnostics)
 *
 * Exit codes: 0 = parent died or normal shutdown.
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>

static HANDLE g_out;
static HHOOK g_mouseHook;
static HHOOK g_kbHook;

/* mouse edge ids: 0 press-left, 1 release-left, 2 press-right, 3 release-right */
#define MOUSE_EDGES 4
static DWORD g_lastEmit[2][MOUSE_EDGES];   /* [source][edge], GetTickCount ms */

static unsigned long long g_cbMouse;
static unsigned long long g_cbKey;
static unsigned long long g_pollEdges;

static void emit_line(const char *s) {
  DWORD written = 0;
  WriteFile(g_out, s, (DWORD)strlen(s), &written, NULL);
}

static int should_emit(int source, int edge) {
  DWORD now = GetTickCount();
  int other = 1 - source;
  if (g_lastEmit[other][edge] != 0 && (now - g_lastEmit[other][edge]) < 40) {
    /* Same physical edge already reported by the other source.
     * Do NOT record the timestamp here: otherwise a genuine second click
     * seen by only one source would be swallowed. */
    return 0;
  }
  g_lastEmit[source][edge] = now;
  return 1;
}

static void emit_button(int source, int edge, int x, int y) {
  static const char *actions[MOUSE_EDGES] = { "PRESS", "RELEASE", "PRESS", "RELEASE" };
  static const char *buttons[MOUSE_EDGES] = { "left", "left", "right", "right" };
  char buf[96];
  if (!should_emit(source, edge)) return;
  g_pollEdges += (source == 1);
  snprintf(buf, sizeof buf, "%s %s %d %d\n", actions[edge], buttons[edge], x, y);
  emit_line(buf);
}

static const char *key_name(UINT vk, char *tmp, size_t tmpSize) {
  if (vk >= 'A' && vk <= 'Z') { tmp[0] = (char)(vk - 'A' + 'a'); tmp[1] = 0; return tmp; }
  if (vk >= '0' && vk <= '9') { tmp[0] = (char)vk; tmp[1] = 0; return tmp; }
  if (vk >= VK_F1 && vk <= VK_F12) {
    snprintf(tmp, tmpSize, "F%d", (int)(vk - VK_F1 + 1));
    return tmp;
  }
  switch (vk) {
    case VK_SPACE: return " ";
    case VK_RETURN: return "Enter";
    case VK_ESCAPE: return "Escape";
    case VK_TAB: return "Tab";
    case VK_BACK: return "Backspace";
    case VK_DELETE: return "Delete";
    case VK_INSERT: return "Insert";
    case VK_LEFT: return "ArrowLeft";
    case VK_UP: return "ArrowUp";
    case VK_RIGHT: return "ArrowRight";
    case VK_DOWN: return "ArrowDown";
    case VK_SHIFT: case VK_LSHIFT: case VK_RSHIFT: return "Shift";
    case VK_CONTROL: case VK_LCONTROL: case VK_RCONTROL: return "Control";
    case VK_MENU: case VK_LMENU: case VK_RMENU: return "Alt";
    case VK_LWIN: case VK_RWIN: return "Meta";
    case VK_CAPITAL: return "CapsLock";
    case VK_NUMLOCK: return "NumLock";
    case VK_SCROLL: return "ScrollLock";
    case VK_SNAPSHOT: return "PrintScreen";
    case VK_PAUSE: return "Pause";
    case VK_PRIOR: return "PageUp";
    case VK_NEXT: return "PageDown";
    case VK_HOME: return "Home";
    case VK_END: return "End";
    case VK_APPS: return "ContextMenu";
    default:
      snprintf(tmp, tmpSize, "VK%02X", (unsigned)vk);
      return tmp;
  }
}

static void emit_key(int fromHook, int down, UINT vk) {
  char tmp[16];
  char buf[48];
  const char *name = key_name(vk, tmp, sizeof tmp);
  snprintf(buf, sizeof buf, "%s %s\n", down ? "KEYPRESS" : "KEYRELEASE", name);
  emit_line(buf);
  g_cbKey += (fromHook != 0);
}

static LRESULT CALLBACK mouse_proc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode >= 0) {
    int edge = -1;
    if (wParam == WM_LBUTTONDOWN) edge = 0;
    else if (wParam == WM_LBUTTONUP) edge = 1;
    else if (wParam == WM_RBUTTONDOWN) edge = 2;
    else if (wParam == WM_RBUTTONUP) edge = 3;
    if (edge >= 0) {
      const MSLLHOOKSTRUCT *st = (const MSLLHOOKSTRUCT *)lParam;
      g_cbMouse++;
      emit_button(0, edge, st->pt.x, st->pt.y);
    }
  }
  return CallNextHookEx(g_mouseHook, nCode, wParam, lParam);
}

static LRESULT CALLBACK kb_proc(int nCode, WPARAM wParam, LPARAM lParam) {
  if (nCode >= 0) {
    int down = 0;
    int interesting = 0;
    if (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN) { down = 1; interesting = 1; }
    else if (wParam == WM_KEYUP || wParam == WM_SYSKEYUP) { interesting = 1; }
    if (interesting) {
      const KBDLLHOOKSTRUCT *st = (const KBDLLHOOKSTRUCT *)lParam;
      emit_key(1, down, (UINT)st->vkCode);
    }
  }
  return CallNextHookEx(g_kbHook, nCode, wParam, lParam);
}

int main(int argc, char **argv) {
  int parentPid = 0;
  int i;
  for (i = 1; i + 1 < argc; i++) {
    if (strcmp(argv[i], "-ParentPid") == 0) parentPid = atoi(argv[i + 1]);
  }

  g_out = GetStdHandle(STD_OUTPUT_HANDLE);
  if (g_out == NULL || g_out == INVALID_HANDLE_VALUE) return 2;
  SetPriorityClass(GetCurrentProcess(), HIGH_PRIORITY_CLASS);

  g_mouseHook = SetWindowsHookExW(WH_MOUSE_LL, mouse_proc, GetModuleHandleW(NULL), 0);
  g_kbHook = SetWindowsHookExW(WH_KEYBOARD_LL, kb_proc, GetModuleHandleW(NULL), 0);

  HANDLE parent = NULL;
  if (parentPid > 0) parent = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)parentPid);

  {
    char buf[160];
    snprintf(buf, sizeof buf,
              "READY\nTICK 0 hookMouse=%d hookKb=%d\n",
              g_mouseHook != NULL ? 1 : 0, g_kbHook != NULL ? 1 : 0);
    emit_line(buf);
  }

  static BYTE keyPrev[256];
  for (i = 0; i < 256; i++) {
    keyPrev[i] = (GetAsyncKeyState(i) & 0x8000) ? 1 : 0;
  }

  int tick = 0;
  int parentChecked = 0;
  DWORD lastStat = GetTickCount();
  MSG msg;

  for (;;) {
    while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
      TranslateMessage(&msg);
      DispatchMessageW(&msg);
    }

    POINT pt;
    pt.x = pt.y = 0;
    GetCursorPos(&pt);

    int left = (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0;
    int right = (GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0;
    if (left && !keyPrev[VK_LBUTTON]) emit_button(1, 0, pt.x, pt.y);
    if (!left && keyPrev[VK_LBUTTON]) emit_button(1, 1, pt.x, pt.y);
    if (right && !keyPrev[VK_RBUTTON]) emit_button(1, 2, pt.x, pt.y);
    if (!right && keyPrev[VK_RBUTTON]) emit_button(1, 3, pt.x, pt.y);
    keyPrev[VK_LBUTTON] = (BYTE)left;
    keyPrev[VK_RBUTTON] = (BYTE)right;

    /* Keyboard polling as second source (hooks normally cover this).
     * Not deduped - the frontend key handlers already pair press/release. */
    if ((tick & 1) == 0) {
      for (i = 8; i < 256; i++) {
        if (i == VK_LBUTTON || i == VK_RBUTTON) continue;
        int down = (GetAsyncKeyState(i) & 0x8000) != 0;
        if ((int)keyPrev[i] != down) {
          keyPrev[i] = (BYTE)down;
          emit_key(0, down, (UINT)i);
        }
      }
    }

    tick++;
    if (tick <= 3) {
      char buf[160];
      snprintf(buf, sizeof buf,
                "TICK %d left=%d right=%d x=%d y=%d hookMouse=%d hookKb=%d\n",
                tick, left, right, (int)pt.x, (int)pt.y,
                g_mouseHook != NULL ? 1 : 0, g_kbHook != NULL ? 1 : 0);
      emit_line(buf);
    }

    DWORD now = GetTickCount();
    if (now - lastStat >= 5000) {
      char buf[160];
      lastStat = now;
      snprintf(buf, sizeof buf, "STAT cbMouse=%llu cbKey=%llu poll=%llu\n",
                g_cbMouse, g_cbKey, g_pollEdges);
      emit_line(buf);
    }

    parentChecked++;
    if (parentChecked >= 80) {
      parentChecked = 0;
      if (parent != NULL) {
        if (WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) break;
      }
    }

    Sleep(12);
  }

  if (parent != NULL) CloseHandle(parent);
  if (g_mouseHook != NULL) UnhookWindowsHookEx(g_mouseHook);
  if (g_kbHook != NULL) UnhookWindowsHookEx(g_kbHook);
  return 0;
}
