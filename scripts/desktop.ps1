<#
.SYNOPSIS
  Desktop hands for Senka: screenshot, mouse, keyboard, windows.

.DESCRIPTION
  Called by src/desktop.ts, never by a worker directly. The request arrives as
  ONE JSON object on stdin, the answer leaves as ONE JSON object on stdout:

    in : {"action":"click","x":10,"y":20,"button":"left"}
    out: {"ok":true, ...}   or   {"ok":false,"error":"..."}

  stdin rather than arguments because `type` carries arbitrary Unicode text,
  and a Windows command line mangles quotes, non-ASCII and newlines.

  COORDINATES. The process declares itself per-monitor DPI aware before doing
  anything, so the screen is measured and the cursor is moved in PHYSICAL
  pixels. The screenshot is then scaled down so its long edge is at most
  MaxEdge, and every coordinate a worker passes back is in THAT image's pixel
  space: this script multiplies by the same factor before moving the cursor.
  Both sides compute the factor from the live screen size with the same rule,
  so a click lands where the model saw the thing.

  VERIFIED ONLY AT 100% DISPLAY SCALING (2026-09-24). The arithmetic is
  unit-tested on synthetic screens through the `map` action; that capture and
  pointer are both physical on a 125%/150% display is the documented Windows
  behaviour of a per-monitor-aware process, but it has not been observed on
  this machine, whose display runs at 100%.

  Screen 0 is the primary monitor; `screen`: 1, 2... names the others. The
  coordinates are pixels of THAT screen's screenshot.

  `serve` (how src/desktop.ts runs it): one request per line, one answer per
  line, until stdin closes. Only this mode installs the keyboard and mouse
  hooks: Esc twice (a real key) stops the hands, a real mouse move between two
  actions pauses them, and the confirmation window accepts only real input.

  This file is ASCII on purpose: Windows PowerShell 5.1 reads a BOM-less file
  as ANSI.
#>
[CmdletBinding()]
param([string]$Mode = '')

$ErrorActionPreference = 'Stop'

$MaxEdge = 1568

$serve = $Mode -eq 'serve'
$stdout = [Console]::OpenStandardOutput()

function Out-Json($obj) {
    $json = $obj | ConvertTo-Json -Compress -Depth 5
    if ($serve) { $json += "`n" }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    # One lock with the hook thread, which writes the stop event.
    [System.Threading.Monitor]::Enter($stdout)
    try { $stdout.Write($bytes, 0, $bytes.Length); $stdout.Flush() } finally { [System.Threading.Monitor]::Exit($stdout) }
}

try {
    $stdin = [Console]::OpenStandardInput()
    $reader = New-Object System.IO.StreamReader($stdin, (New-Object System.Text.UTF8Encoding($false)))
    if (-not $serve) {
        $raw = $reader.ReadToEnd()
        if ([string]::IsNullOrWhiteSpace($raw)) { throw 'no request on stdin' }
        $req = $raw | ConvertFrom-Json
    }

    Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// Low-level hooks on their own thread: what the PERSON does, as opposed to what
// a program sends (Windows flags the latter as injected).
public static class SenkaGuard {
    delegate IntPtr Hook(int code, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, Hook cb, IntPtr mod, uint thread);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint a, uint b);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string n);
    [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr w; public IntPtr l; public uint time; public int x; public int y; }
    [StructLayout(LayoutKind.Sequential)] struct KB { public uint vk; public uint scan; public uint flags; public uint time; public IntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct MS { public int x; public int y; public uint data; public uint flags; public uint time; public IntPtr extra; }

    public static volatile bool Installed, Stopped;
    public static long Travel, KeyTick, ClickTick, InjectedTick;
    public static int ClickX, ClickY;
    static long lastEsc; static int lx, ly; static bool have;
    static Hook kb, ms; // referenced so they are not collected
    static Action stopped;

    public static long Now() { return DateTime.UtcNow.Ticks / 10000; }
    public static void ResetTravel() { Travel = 0; have = false; }

    public static bool Start(Stream output) {
        stopped = () => {
            var b = Encoding.UTF8.GetBytes("{\"event\":\"stop\"}\n");
            lock (output) { output.Write(b, 0, b.Length); output.Flush(); }
        };
        var ready = new ManualResetEvent(false);
        var t = new Thread(() => {
            kb = Keyboard; ms = Pointer;
            var mod = GetModuleHandle(null);
            Installed = SetWindowsHookEx(13, kb, mod, 0) != IntPtr.Zero && SetWindowsHookEx(14, ms, mod, 0) != IntPtr.Zero;
            ready.Set();
            MSG m;
            while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
        });
        t.IsBackground = true;
        t.Start();
        ready.WaitOne(3000);
        return Installed;
    }

    static IntPtr Keyboard(int code, IntPtr w, IntPtr l) {
        if (code >= 0) {
            var k = (KB)Marshal.PtrToStructure(l, typeof(KB));
            bool down = w.ToInt64() == 0x100 || w.ToInt64() == 0x104;
            if ((k.flags & 0x10) != 0) InjectedTick = Now();
            else if (down) {
                if (k.vk == 0x1B) {
                    if (Now() - lastEsc < 600 && !Stopped) { Stopped = true; ThreadPool.QueueUserWorkItem(_ => stopped()); }
                    lastEsc = Now();
                }
                if (k.vk == 0x0D || k.vk == 0x20) KeyTick = Now();
            }
        }
        return CallNextHookEx(IntPtr.Zero, code, w, l);
    }

    static IntPtr Pointer(int code, IntPtr w, IntPtr l) {
        if (code >= 0) {
            var m = (MS)Marshal.PtrToStructure(l, typeof(MS));
            if ((m.flags & 0x01) != 0) InjectedTick = Now();
            else if (w.ToInt64() == 0x200) {
                if (have) Travel += Math.Abs(m.x - lx) + Math.Abs(m.y - ly);
                lx = m.x; ly = m.y; have = true;
            }
            else if (w.ToInt64() == 0x201) { ClickTick = Now(); ClickX = m.x; ClickY = m.y; }
        }
        return CallNextHookEx(IntPtr.Zero, code, w, l);
    }
}

public static class SenkaDesktop {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION u; }

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int index, int value);
    // Layered + transparent + never activated: the window is only looked at.
    public static void PassThrough(IntPtr h) { SetWindowLong(h, -20, GetWindowLong(h, -20) | 0x80000 | 0x20 | 0x08000000 | 0x80); }
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr tok);
    [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr tok, int cls, out int info, int len, out int ret);

    // True when either call succeeded. Both failing means the coordinate
    // system is unknown, which the caller must not paper over.
    public static bool DpiAware() {
        // PER_MONITOR_AWARE_V2 = -4. Fallback for older builds.
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return true; } catch (EntryPointNotFoundException) {}
        return SetProcessDPIAware();
    }

    static int TokenElevated(IntPtr proc) {
        IntPtr tok;
        if (!OpenProcessToken(proc, 0x0008 /* TOKEN_QUERY */, out tok)) return -1;
        try {
            int elevated, ret;
            if (!GetTokenInformation(tok, 20 /* TokenElevation */, out elevated, 4, out ret)) return -1;
            return elevated != 0 ? 1 : 0;
        } finally { CloseHandle(tok); }
    }

    // 1 elevated, 0 not, -1 unknown (access denied -- treated as elevated by the caller).
    public static int Elevated(uint pid) {
        IntPtr p = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
        if (p == IntPtr.Zero) return -1;
        try { return TokenElevated(p); } finally { CloseHandle(p); }
    }

    public static bool SelfElevated() { return TokenElevated(GetCurrentProcess()) == 1; }

    public static IntPtr RootAt(int x, int y) {
        var p = new POINT(); p.X = x; p.Y = y;
        return GetAncestor(WindowFromPoint(p), 2 /* GA_ROOT */);
    }

    public static string Title(IntPtr h) {
        int n = GetWindowTextLength(h);
        var sb = new StringBuilder(n + 1);
        GetWindowText(h, sb, sb.Capacity);
        return sb.ToString();
    }

    static INPUT Mouse(uint flags, uint data) {
        var i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i;
    }
    static INPUT Key(ushort vk, ushort scan, uint flags) {
        var i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i;
    }
    static uint Send(List<INPUT> list) {
        var arr = list.ToArray();
        return SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
    }

    public static uint Click(string button, bool twice) {
        uint down = 0x0002, up = 0x0004;             // left
        if (button == "right") { down = 0x0008; up = 0x0010; }
        else if (button == "middle") { down = 0x0020; up = 0x0040; }
        var l = new List<INPUT>();
        for (int k = 0; k < (twice ? 2 : 1); k++) { l.Add(Mouse(down, 0)); l.Add(Mouse(up, 0)); }
        return Send(l);
    }

    public static uint Wheel(int dx, int dy) {
        var l = new List<INPUT>();
        // Positive dy scrolls DOWN, as on a web page; the wheel's own sign is the opposite.
        if (dy != 0) l.Add(Mouse(0x0800, unchecked((uint)(-dy * 120))));
        if (dx != 0) l.Add(Mouse(0x01000, unchecked((uint)(dx * 120))));
        return l.Count == 0 ? 0 : Send(l);
    }

    public static uint TypeText(string text) {
        var l = new List<INPUT>();
        foreach (char c in text) {
            if (c == '\r') continue;
            if (c == '\n') { l.Add(Key(0x0D, 0, 0)); l.Add(Key(0x0D, 0, 2)); continue; }
            // KEYEVENTF_UNICODE: the character itself, independent of keyboard layout.
            l.Add(Key(0, c, 0x0004)); l.Add(Key(0, c, 0x0004 | 0x0002));
        }
        return l.Count == 0 ? 0 : Send(l);
    }

    public static uint Combo(ushort[] mods, ushort key) {
        var l = new List<INPUT>();
        foreach (var m in mods) l.Add(Key(m, 0, 0));
        l.Add(Key(key, 0, 0)); l.Add(Key(key, 0, 2));
        for (int k = mods.Length - 1; k >= 0; k--) l.Add(Key(mods[k], 0, 2));
        return Send(l);
    }

    public static uint TapAlt() {
        // Windows refuses SetForegroundWindow to a background process unless it
        // received the last input event. A synthetic Alt tap is that event.
        // An unassigned key inside the tap: Alt alone would move the keyboard to the
        // window's menu (measured in Chrome: it landed on the "Chrome" button).
        var l = new List<INPUT>(); l.Add(Key(0x12, 0, 0)); l.Add(Key(0xE8, 0, 0)); l.Add(Key(0xE8, 0, 2)); l.Add(Key(0x12, 0, 2)); return Send(l);
    }

    public static List<object[]> Windows() {
        var list = new List<object[]>();
        EnumWindows((h, l) => {
            if (!IsWindowVisible(h)) return true;
            int n = GetWindowTextLength(h);
            if (n == 0) return true;
            var sb = new StringBuilder(n + 1);
            GetWindowText(h, sb, sb.Capacity);
            uint pid; GetWindowThreadProcessId(h, out pid);
            list.Add(new object[] { h.ToInt64(), sb.ToString(), (long)pid });
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
'@

    if (-not [SenkaDesktop]::DpiAware()) {
        throw 'could not make the helper DPI aware; screenshot and pointer coordinates would disagree'
    }

    # The whole coordinate contract, in ONE place: physical screen size ->
    # scale factor and screenshot size, and screenshot pixel -> physical pixel.
    # The `map` action below exposes exactly this to tests with a synthetic
    # screen size, because the DPI half can only be observed on a scaled
    # display and the arithmetic must not wait for one.
    function Get-Mapping([int]$pw, [int]$ph) {
        $long = [Math]::Max($pw, $ph)
        $f = if ($long -gt $MaxEdge) { $MaxEdge / $long } else { 1.0 }
        return @{ factor = $f; width = [int][Math]::Round($pw * $f); height = [int][Math]::Round($ph * $f); pw = $pw; ph = $ph }
    }

    function Map-Point($map, $x, $y) {
        if ($null -eq $x -or $null -eq $y) { throw 'x and y are required' }
        $fx = [double]$x; $fy = [double]$y
        if ($fx -lt 0 -or $fy -lt 0 -or $fx -ge $map.width -or $fy -ge $map.height) {
            throw "($x, $y) is outside the screenshot, which is $($map.width) x $($map.height)"
        }
        # Clamped to the last physical pixel: rounding the last screenshot
        # pixel up must not step off the screen.
        return @(
            [Math]::Min($map.pw - 1, [int][Math]::Round($fx / $map.factor)),
            [Math]::Min($map.ph - 1, [int][Math]::Round($fy / $map.factor))
        )
    }

    # The chosen screen's rectangle in physical pixels. Screen 0 is the primary
    # one (SM_CXSCREEN / SM_CYSCREEN); the others are asked of Windows.
    function Set-Screen($index) {
        $script:left = 0; $script:top = 0
        $script:sw = [SenkaDesktop]::GetSystemMetrics(0)
        $script:sh = [SenkaDesktop]::GetSystemMetrics(1)
        if ($null -ne $index -and [int]$index -ne 0) {
            Add-Type -AssemblyName System.Windows.Forms
            $others = @([System.Windows.Forms.Screen]::AllScreens | Where-Object { -not $_.Primary })
            if ([int]$index -lt 0 -or [int]$index -gt $others.Count) { throw "there is no screen $index; this computer has $($others.Count + 1)" }
            $b = $others[[int]$index - 1].Bounds
            $script:left = $b.X; $script:top = $b.Y; $script:sw = $b.Width; $script:sh = $b.Height
        }
        $script:screen = Get-Mapping $script:sw $script:sh
        $script:scale = $script:screen.factor
        $script:iw = $script:screen.width
        $script:ih = $script:screen.height
    }

    function To-Physical($x, $y) {
        $p = Map-Point $screen $x $y
        return @(($p[0] + $left), ($p[1] + $top))
    }

    # What Windows UI Automation says is at a point, or has the keyboard. A
    # picture or a label inside a button answers for the button.
    function Get-Element($req) {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
        if ($null -ne $req.x) {
            $p = To-Physical $req.x $req.y
            $el = [System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($p[0], $p[1])))
        } else { $el = [System.Windows.Automation.AutomationElement]::FocusedElement }
        if ($null -eq $el) { return $null }
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $name = $el.Current.Name
        $type = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
        $up = $el
        for ($i = 0; $i -lt 3 -and @('Text', 'Image') -contains $type; $i++) {
            $up = $walker.GetParent($up)
            if ($null -eq $up) { break }
            $t = $up.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
            if (@('Button', 'SplitButton', 'Hyperlink', 'MenuItem') -contains $t) {
                $type = $t
                if ($up.Current.Name) { $name = $up.Current.Name }
            }
        }
        return @{ name = [string]$name; type = [string]$type; window = [SenkaDesktop]::Title([SenkaDesktop]::GetForegroundWindow()) }
    }

    # The page a browser window shows. A browser keeps the pages of its other tabs
    # in the same tree (measured in Chrome, 2026-12-18), with places on the screen
    # they no longer have: read from one of those, a link was clicked where it was
    # not, and the address was another tab's. So the page is the one that is really
    # UNDER a point of the window; only when that cannot be told, the one the
    # window's title is named after. Null when neither says -- never a guess.
    function Get-Address($doc) {
        $p = $null
        if ($null -ne $doc -and $doc.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p) -and ([string]$p.Current.Value) -match '^[a-z][a-z0-9+.-]*:') { return [string]$p.Current.Value }
        return $null
    }

    function Get-Page($root, [string]$title) {
        $AE = [System.Windows.Automation.AutomationElement]
        $CT = [System.Windows.Automation.ControlType]
        try {
            $r = $root.Current.BoundingRectangle
            if (-not $r.IsEmpty -and $r.Width -gt 0) {
                $up = $AE::FromPoint((New-Object System.Windows.Point(($r.X + $r.Width / 2), ($r.Y + $r.Height * 0.6))))
                $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
                $doc = $null; $mine = $false
                for ($i = 0; $i -lt 80 -and $null -ne $up; $i++) {
                    if ($up.Current.ControlType -eq $CT::Document) { $doc = $up }
                    if ($up -eq $root) { $mine = $true; break }
                    $up = $walker.GetParent($up)
                }
                # Under the point but in another window (this one is covered): not this window's page.
                if ($mine -and $null -ne $doc) { return $doc }
                if ($mine) { return $null }
            }
        } catch { } # a window that is closing cannot be asked what is under a point: its title decides, below
        $docs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Document)))
        $best = $null; $bestLen = 0; $same = 0
        foreach ($d in $docs) {
            $n = [string]$d.Current.Name
            if ($n.Length -eq 0 -or -not $title.StartsWith($n, [StringComparison]::OrdinalIgnoreCase)) { continue }
            if ($n.Length -gt $bestLen) { $best = $d; $bestLen = $n.Length; $same = 1 } elseif ($n.Length -eq $bestLen) { $same++ }
        }
        # Two tabs with the same title: which one is in front cannot be told from here.
        if ($same -eq 1) { return $best }
        return $null
    }

    # A control by its name, in the named window or the one in front: the exact
    # name first, else the first control whose name CONTAINS it ("Geberit" finds
    # the link of a video about it). In a browser only the page in front and the
    # browser's own buttons count, never a tab nobody sees.
    function Find-Control($req) {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
        $AE = [System.Windows.Automation.AutomationElement]
        $CT = [System.Windows.Automation.ControlType]
        $h = [SenkaDesktop]::GetForegroundWindow()
        if ($req.window) {
            $want = ([string]$req.window).ToLower()
            $match = [SenkaDesktop]::Windows() | Where-Object { $_[1].ToLower().Contains($want) } | Select-Object -First 1
            if ($null -eq $match) { throw "no visible window title contains: $($req.window)" }
            $h = [IntPtr]::new([long]$match[0])
        }
        $root = $AE::FromHandle($h)
        $page = Get-Page $root ([SenkaDesktop]::Title($h))
        $name = ([string]$req.name).Trim()
        $kinds = @('Hyperlink', 'Button', 'SplitButton', 'Edit', 'ComboBox', 'ListItem', 'MenuItem', 'TabItem', 'CheckBox', 'RadioButton', 'Image', 'Text') | ForEach-Object { New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::$_) }
        $any = New-Object System.Windows.Automation.OrCondition($kinds)
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $inPage = {
            param($el)
            $up = $el
            for ($i = 0; $i -lt 80 -and $null -ne $up; $i++) {
                if ($up.Current.ControlType -eq $CT::Document) { return $true }
                $up = $walker.GetParent($up)
            }
            return $false
        }
        $exact = $null; $part = $null; $partWeak = $false; $hidden = 0
        # A label inside a link says the same words as the link: the thing to press wins.
        $weak = @('Text', 'Image')
        # Names and places come back with the search, in one call: asking each control costs a call apiece.
        $cache = New-Object System.Windows.Automation.CacheRequest
        $cache.Add($AE::NameProperty); $cache.Add($AE::ControlTypeProperty); $cache.Add($AE::BoundingRectangleProperty)
        $onScreen = {
            param($r)
            if ($r.IsEmpty -or $r.Width -le 0) { return $null }
            $cx = ($r.X + $r.Width / 2 - $left) * $scale
            $cy = ($r.Y + $r.Height / 2 - $top) * $scale
            if ($cx -lt 0 -or $cy -lt 0 -or $cx -ge $iw -or $cy -ge $ih) { return $null }
            return @{ x = [Math]::Round($cx, 1); y = [Math]::Round($cy, 1) }
        }
        # A page opened a moment ago is still putting itself together, in bursts (measured on
        # YouTube: a shell of 5 controls, then 48, then 256 over five seconds; until the last,
        # its "Search" button stood where the microphone button ended up and the search field
        # did not exist). Nothing on it is chosen until it has shown the same count three times
        # running, for at most 6 s after it was opened (a page that keeps growing is not waited for longer).
        $settled = 0; $was = -1
        while ($null -ne $page -and $settled -lt 2 -and $script:opened -is [DateTime] -and ([DateTime]::UtcNow - $script:opened).TotalSeconds -lt 6) {
            $now = $page.FindAll([System.Windows.Automation.TreeScope]::Descendants, $any).Count
            if ($now -ge 20 -and $now -eq $was) { $settled++ } else { $settled = 0 }
            $was = $now
            if ($settled -lt 2) { Start-Sleep -Milliseconds 300; $page = Get-Page $root ([SenkaDesktop]::Title($h)) }
        }
        if ($null -ne $page) { $script:opened = $null } # it had its time: the next step does not wait again
        $exactField = $false
        $fields = @('Edit', 'ComboBox')
        $scan = {
            param($from)
            $use = $cache.Activate()
            try { $found = $from.FindAll([System.Windows.Automation.TreeScope]::Descendants, $any) } finally { $use.Dispose() }
            foreach ($el in $found) {
                $n = [string]$el.Cached.Name
                if ($n.IndexOf($name, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
                if ($from -eq $root -and $null -ne $page -and (& $inPage $el)) { continue }
                if ($null -eq (& $onScreen $el.Cached.BoundingRectangle)) { $hidden++; continue }
                $kind = $el.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', ''
                if ($n.Trim() -ieq $name) {
                    # A field and a button under one name ("Search"): the field. Clicking it only
                    # puts the keyboard there; the button acts.
                    $isField = $fields -contains $kind
                    if ($null -eq $exact -or ($isField -and -not $exactField)) { $exact = $el; $exactField = $isField }
                    continue
                }
                $isWeak = $weak -contains $kind
                if ($null -eq $part -or ($partWeak -and -not $isWeak)) { $part = $el; $partWeak = $isWeak }
            }
        }
        # The page in front first, then the window's own controls. A page still loading has no
        # controls yet (measured: "Search" then found the browser's own "Address and search bar",
        # and the words went to Google). So the browser's own controls answer at once only by the
        # exact name; one that merely contains the words waits until the page has stopped
        # growing (the same count three times running) or its time is up.
        $web = $null -ne $page -or $null -ne $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $CT::Document)))
        $tries = if ($web) { 12 } else { 1 }
        $own = $null; $ownHidden = 0; $count = -1; $same = 0
        for ($t = 0; $t -lt $tries -and $null -eq $exact -and $null -eq $part -and $hidden -eq 0; $t++) {
            if ($t -gt 0) { Start-Sleep -Milliseconds 300; $page = Get-Page $root ([SenkaDesktop]::Title($h)) }
            if ($null -ne $page) {
                $was = $count
                . $scan $page
                $count = $found.Count
                if ($count -gt 0 -and $count -eq $was) { $same++ } else { $same = 0 }
            }
            if ($t -eq 0 -and $null -eq $exact -and $null -eq $part -and $hidden -eq 0) {
                # The window's own controls, skipping every page (those are other tabs): read once,
                # they do not change while a page loads.
                . $scan $root
                if ($null -eq $exact) { $own = $part; $ownHidden = $hidden; $part = $null; $partWeak = $false; $hidden = 0 }
            }
            if ($same -ge 2 -or ($null -eq $page -and $t -ge 4)) { break }
        }
        if ($null -eq $exact -and $null -eq $part -and $hidden -eq 0) { $part = $own; $hidden = $ownHidden }
        $el = if ($null -ne $exact) { $exact } else { $part }
        if ($null -ne $el) {
            # A page that is still loading moves what is on it (measured on YouTube's results:
            # the link was clicked where it had been a moment before). Its place is read
            # until it stands still, and only then answered.
            $r = $el.Current.BoundingRectangle
            for ($i = 0; $i -lt 8; $i++) {
                Start-Sleep -Milliseconds 200
                $now = $el.Current.BoundingRectangle
                if ($now -eq $r) { break }
                $r = $now
            }
            # What is at that spot must be the control itself, a part of it, or what it sits in.
            # Measured on YouTube while it was still laying itself out: "Search" stood still for a
            # moment, then the microphone button moved to its place and took the click; and a
            # dialog over the page took 27 clicks meant for what was under it. Only something
            # ELSE at the spot holds the click: a browser first answers with the whole page
            # around the control and names the control itself when asked again.
            $under = {
                param($r)
                if ($r.IsEmpty -or $r.Width -le 0) { return '' } # not on screen: said just below
                try { $hit = $AE::FromPoint((New-Object System.Windows.Point(($r.X + $r.Width / 2), ($r.Y + $r.Height / 2)))) }
                catch { return '' } # Windows cannot say what is there: the click is not held for that
                $up = $hit
                for ($i = 0; $i -lt 15 -and $null -ne $up; $i++) { if ($up -eq $el) { return '' }; $up = $walker.GetParent($up) }
                $up = $el
                for ($i = 0; $i -lt 40 -and $null -ne $up; $i++) { $up = $walker.GetParent($up); if ($null -ne $up -and $up -eq $hit) { return $(if ($i -lt 3) { '' } else { 'around' }) } }
                $what = [string]$hit.Current.Name
                return (($hit.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '') + ' "' + $what.Substring(0, [Math]::Min(60, $what.Length)) + '"')
            }
            $other = & $under $r
            for ($i = 0; $i -lt 3 -and $other -ne ''; $i++) { Start-Sleep -Milliseconds 300; $r = $el.Current.BoundingRectangle; $other = & $under $r }
            if ($other -ne '' -and $other -ne 'around') { throw "`"$name`" is not what is at its place on the screen: $other is there (it moved, or a dialog or a menu is on top of it). Look at the screen first" }
            $at = & $onScreen $r
            if ($null -eq $at) { throw "`"$name`" moved out of the visible part of this screen: look again" }
            $n = [string]$el.Cached.Name
            $at.label = $n.Substring(0, [Math]::Min(120, $n.Length))
            $at.kind = ($el.Cached.ControlType.ProgrammaticName -replace '^ControlType\.', '')
            return $at
        }
        if ($hidden -gt 0) { throw "`"$name`" is there but not in the visible part of this screen: scroll to it, or give `"screen`"" }
        throw "no control named `"$name`" there; take a screenshot and click by x and y"
    }

    # The owner's yes for one action. Only a REAL click on the button, or a real
    # Enter/Space on it, counts: a program's click leaves no physical event.
    function Show-Confirm([string]$text) {
        if (-not [SenkaGuard]::Installed) { return $false }
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $form = New-Object System.Windows.Forms.Form
        $form.Text = 'Senka pita'
        $form.TopMost = $true
        $form.StartPosition = 'CenterScreen'
        $form.FormBorderStyle = 'FixedDialog'
        $form.MaximizeBox = $false; $form.MinimizeBox = $false
        $form.AutoScaleMode = 'Dpi'
        $form.ClientSize = New-Object System.Drawing.Size(520, 210)
        $form.Font = New-Object System.Drawing.Font('Segoe UI', 10)
        $label = New-Object System.Windows.Forms.Label
        $label.SetBounds(20, 16, 480, 120)
        $label.Text = $text
        $yes = New-Object System.Windows.Forms.Button
        $yes.Text = 'Dozvoli'; $yes.SetBounds(270, 155, 110, 36)
        $no = New-Object System.Windows.Forms.Button
        $no.Text = 'Odbij'; $no.SetBounds(390, 155, 110, 36)
        $form.Controls.AddRange(@($label, $no, $yes))
        $script:confirmed = $false
        $opened = [SenkaGuard]::Now()
        $yes.Add_Click({
                $now = [SenkaGuard]::Now()
                $rect = $yes.RectangleToScreen($yes.ClientRectangle)
                $mouse = [SenkaGuard]::ClickTick -gt $opened -and ($now - [SenkaGuard]::ClickTick) -lt 3000 -and [SenkaGuard]::ClickTick -gt [SenkaGuard]::InjectedTick -and $rect.Contains([SenkaGuard]::ClickX, [SenkaGuard]::ClickY)
                $keyed = $yes.Focused -and [SenkaGuard]::KeyTick -gt $opened -and ($now - [SenkaGuard]::KeyTick) -lt 3000 -and [SenkaGuard]::KeyTick -gt [SenkaGuard]::InjectedTick
                if ($mouse -or $keyed) { $script:confirmed = $true; $form.Close() }
            })
        $no.Add_Click({ $form.Close() })
        $form.CancelButton = $no
        $form.ActiveControl = $no
        $timer = New-Object System.Windows.Forms.Timer
        $timer.Interval = 60000
        $timer.Add_Tick({ $form.Close() })
        $timer.Start()
        $form.Add_Shown({ $form.Activate() })
        [void]$form.ShowDialog()
        $timer.Stop(); $form.Dispose()
        return $script:confirmed
    }

    function Move-To($x, $y) {
        $p = To-Physical $x $y
        if (-not [SenkaDesktop]::SetCursorPos($p[0], $p[1])) { throw 'SetCursorPos failed' }
        # Read back, never assumed: a clipped cursor (ClipCursor) or a lost DPI
        # context leaves the pointer somewhere else, and the click lands there.
        $pt = New-Object SenkaDesktop+POINT
        [void][SenkaDesktop]::GetCursorPos([ref]$pt)
        if ([Math]::Abs($pt.X - $p[0]) -gt 1 -or [Math]::Abs($pt.Y - $p[1]) -gt 1) {
            throw "the pointer did not reach ($x, $y): it is at physical ($($pt.X), $($pt.Y)), asked ($($p[0]), $($p[1]))"
        }
        return $p
    }

    $selfElevated = [SenkaDesktop]::SelfElevated()

    # The window input will actually reach, checked BEFORE sending. Windows
    # drops input to a more privileged window (UIPI) WITHOUT saying so --
    # SendInput still returns the full count -- so an elevated target is
    # refused here, where it can still be named.
    function Get-Target([IntPtr]$h) {
        if ($h -eq [IntPtr]::Zero) { throw 'there is no window to receive the input' }
        $tpid = [uint32]0
        [void][SenkaDesktop]::GetWindowThreadProcessId($h, [ref]$tpid)
        $title = [SenkaDesktop]::Title($h)
        if (-not $selfElevated -and [SenkaDesktop]::Elevated($tpid) -ne 0) {
            throw "the target window `"$title`" (pid $tpid) runs as administrator or cannot be inspected; Windows would silently drop the input"
        }
        return @{ title = $title; pid = $tpid }
    }

    function Assert-Sent([uint32]$sent, [int]$expected, [string]$what) {
        # Fewer events than sent means SendInput refused some (e.g. another
        # thread holds the input desktop). Reported, never assumed delivered.
        if ($sent -ne $expected) {
            throw "$what was blocked: $sent of $expected input events delivered"
        }
    }

    $vk = @{
        'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'meta' = 0x5B; 'cmd' = 0x5B
        'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B; 'space' = 0x20
        'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D
        'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27
        'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pagedown' = 0x22
    }
    $modKeys = @('ctrl', 'control', 'shift', 'alt', 'win', 'meta', 'cmd')

    function Get-Vk([string]$name) {
        $n = $name.Trim().ToLower()
        if ($vk.ContainsKey($n)) { return [uint16]$vk[$n] }
        if ($n -match '^f([1-9]|1[0-2])$') { return [uint16](0x6F + [int]$Matches[1]) }
        if ($n -match '^[a-z0-9]$') { return [uint16][int][char]$n.ToUpper() }
        throw "unknown key: $name"
    }

    function Invoke-Request($req) {
    Set-Screen $req.screen
    switch ([string]$req.action) {
        'probe' { Out-Json @{ ok = $true; element = (Get-Element $req) } }
        'find' { $at = Find-Control $req; Out-Json @{ ok = $true; x = $at.x; y = $at.y; label = $at.label; kind = $at.kind } }
        'open' {
            # A web address in the default browser; nothing else is ever started this way.
            $address = [string]$req.address
            if ($address -notmatch '^https?://[^\s"''<>`]+$') { throw 'only a web address is opened' }
            # The default browser's process, so another program's changing title is not taken for it.
            $browser = $null
            try {
                $progId = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice').ProgId
                $cmd = (Get-ItemProperty "Registry::HKEY_CLASSES_ROOT\$progId\shell\open\command").'(default)'
                if ($cmd -match '([^\\"]+)\.exe') { $browser = $Matches[1] }
            } catch { } # no default browser on record: then any window whose title changes took the tab
            $ofBrowser = { param($w) $null -eq $browser -or ((Get-Process -Id ([int]$w[2]) -ErrorAction SilentlyContinue).ProcessName -eq $browser) }
            $before = @{}
            foreach ($w in [SenkaDesktop]::Windows()) { $before[[string]$w[0]] = [string]$w[1] }
            Start-Process $address
            # The browser opens the tab, but Windows may leave it BEHIND the window in
            # front (measured: the page opened under Senka's own window, and the keys
            # that followed went into Senka). The browser window whose title changed
            # is the one that took the tab: it is brought forward.
            $h = [IntPtr]::Zero
            $until = [DateTime]::UtcNow.AddSeconds(5)
            while ($h -eq [IntPtr]::Zero -and [DateTime]::UtcNow -lt $until) {
                Start-Sleep -Milliseconds 150
                foreach ($w in [SenkaDesktop]::Windows()) {
                    if ($before[[string]$w[0]] -ne [string]$w[1] -and (& $ofBrowser $w)) { $h = [IntPtr]::new([long]$w[0]); break }
                }
            }
            if ($h -eq [IntPtr]::Zero -and $null -ne $browser) {
                $first = [SenkaDesktop]::Windows() | Where-Object { & $ofBrowser $_ } | Select-Object -First 1
                if ($null -ne $first) { $h = [IntPtr]::new([long]$first[0]) }
            }
            $shown = ($h -ne [IntPtr]::Zero -and [SenkaDesktop]::GetForegroundWindow() -eq $h)
            if ($h -ne [IntPtr]::Zero -and -not $shown) {
                if ([SenkaDesktop]::IsIconic($h)) { [void][SenkaDesktop]::ShowWindow($h, 9) }
                [void][SenkaDesktop]::TapAlt()
                [void][SenkaDesktop]::SetForegroundWindow($h)
                Start-Sleep -Milliseconds 100
                $shown = ([SenkaDesktop]::GetForegroundWindow() -eq $h)
            }
            # From here the page gets its time to put itself together (Find-Control).
            $script:opened = [DateTime]::UtcNow
            Out-Json @{ ok = $true; shown = $shown }
        }
        'state' {
            # What is REALLY in front, read from Windows and not from a picture:
            # the window, the page address (a browser's page says it), what has
            # the keyboard, and on request the words on the page. Reads only.
            Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
            $AE = [System.Windows.Automation.AutomationElement]
            $h = [SenkaDesktop]::GetForegroundWindow()
            $out = @{ ok = $true; title = [SenkaDesktop]::Title($h); address = $null; focus = $null; text = $null; links = $null }
            try {
                $root = $AE::FromHandle($h)
                $page = Get-Page $root $out.title
                $out.address = Get-Address $page
                if ($req.text) {
                    $from = if ($null -ne $page) { $page } else { $root }
                    $kinds = @('Text', 'Hyperlink', 'Edit', 'ComboBox', 'Button', 'ListItem') | ForEach-Object { New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::$_) }
                    $names = New-Object System.Collections.Generic.List[string]
                    $cache = New-Object System.Windows.Automation.CacheRequest
                    $cache.Add($AE::NameProperty)
                    $use = $cache.Activate()
                    try { $found = $from.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.OrCondition($kinds))) } finally { $use.Dispose() }
                    foreach ($e in $found) {
                        if ($names.Count -ge 1500) { break }
                        $n = [string]$e.Cached.Name
                        if ($n.Trim() -ne '') { $names.Add($n.Substring(0, [Math]::Min(300, $n.Length))) }
                    }
                    $out.text = ($names -join "`n")
                }
                if ($req.links) {
                    # The links a person sees on this screen, by name: what a click by name can reach.
                    $from = if ($null -ne $page) { $page } else { $root }
                    $cache = New-Object System.Windows.Automation.CacheRequest
                    $cache.Add($AE::NameProperty); $cache.Add($AE::BoundingRectangleProperty)
                    $use = $cache.Activate()
                    try { $found = $from.FindAll([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::Hyperlink))) } finally { $use.Dispose() }
                    $seen = New-Object System.Collections.Generic.List[string]
                    foreach ($e in $found) {
                        if ($seen.Count -ge 40) { break }
                        $n = ([string]$e.Cached.Name).Trim()
                        $r = $e.Cached.BoundingRectangle
                        if ($n.Length -lt 4 -or $r.IsEmpty -or $r.Width -le 0) { continue }
                        $cx = ($r.X + $r.Width / 2 - $left) * $scale
                        $cy = ($r.Y + $r.Height / 2 - $top) * $scale
                        if ($cx -lt 0 -or $cy -lt 0 -or $cx -ge $iw -or $cy -ge $ih) { continue }
                        $n = $n.Substring(0, [Math]::Min(100, $n.Length))
                        if (-not $seen.Contains($n)) { $seen.Add($n) }
                    }
                    $out.links = @($seen)
                }
            } catch { $out.unread = $_.Exception.Message }
            try {
                $f = $AE::FocusedElement
                if ($null -ne $f) {
                    $type = $f.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
                    $name = [string]$f.Current.Name
                    $value = $null; $editable = $null
                    if ($f.Current.IsPassword) { $editable = $true }
                    else {
                        $p = $null
                        if ($f.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) {
                            $value = [string]$p.Current.Value
                            $value = $value.Substring(0, [Math]::Min(400, $value.Length))
                            if (-not $p.Current.IsReadOnly) { $editable = $true } elseif ($type -eq 'Document') { $editable = $false }
                        }
                        if ($null -eq $editable) {
                            if (@('Edit', 'ComboBox') -contains $type) { $editable = $true }
                            elseif (@('Button', 'SplitButton', 'Hyperlink', 'ListItem', 'Image', 'MenuItem', 'TabItem', 'CheckBox', 'RadioButton', 'Text') -contains $type) { $editable = $false }
                        }
                    }
                    $out.focus = @{ type = $type; name = $name.Substring(0, [Math]::Min(120, $name.Length)); value = $value; editable = $editable }
                }
            } catch { $out.unread = $_.Exception.Message }
            Out-Json $out
        }
        'confirm' {
            $front = [SenkaDesktop]::GetForegroundWindow()
            $yes = [bool](Show-Confirm ([string]$req.text))
            # Back to the window the action was meant for, or a key would go elsewhere.
            [void][SenkaDesktop]::SetForegroundWindow($front)
            Start-Sleep -Milliseconds 200
            # The mouse travelled to the button: that is the answer, not the person taking over.
            [SenkaGuard]::ResetTravel()
            Out-Json @{ ok = $true; confirmed = $yes }
        }
        'point' {
            # A ring around the spot, for a few seconds; clicks pass through it.
            Add-Type -AssemblyName System.Windows.Forms, System.Drawing
            $p = To-Physical $req.x $req.y
            $form = New-Object System.Windows.Forms.Form
            $form.FormBorderStyle = 'None'; $form.ShowInTaskbar = $false; $form.TopMost = $true
            $form.StartPosition = 'Manual'
            $form.BackColor = [System.Drawing.Color]::Magenta; $form.TransparencyKey = [System.Drawing.Color]::Magenta
            $form.SetBounds(($p[0] - 60), ($p[1] - 60), 120, 120)
            $form.Add_Paint({
                    param($s, $e)
                    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 255, 148, 69), 7)
                    $e.Graphics.DrawEllipse($pen, 8, 8, ($s.ClientSize.Width - 16), ($s.ClientSize.Height - 16))
                    $pen.Dispose()
                })
            [SenkaDesktop]::PassThrough($form.Handle)
            [void][SenkaDesktop]::ShowWindow($form.Handle, 4)
            $until = [DateTime]::UtcNow.AddSeconds(3)
            while ([DateTime]::UtcNow -lt $until) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 30 }
            $form.Dispose()
            Out-Json @{ ok = $true }
        }
        'resume' { [SenkaGuard]::Stopped = $false; $script:paused = $false; [SenkaGuard]::ResetTravel(); Out-Json @{ ok = $true } }
        # The voice's own second try after the owner's mouse paused it (voice-screen.ts): never lifts a stop.
        'unpause' { $script:paused = $false; [SenkaGuard]::ResetTravel(); Out-Json @{ ok = $true } }
        'screenshot' {
            Add-Type -AssemblyName System.Drawing
            $bmp = New-Object System.Drawing.Bitmap($sw, $sh)
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            $g.CopyFromScreen($left, $top, 0, 0, $bmp.Size)
            $g.Dispose()
            $out = $bmp
            if ($scale -lt 1.0) {
                $out = New-Object System.Drawing.Bitmap($iw, $ih)
                $g2 = [System.Drawing.Graphics]::FromImage($out)
                $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $g2.DrawImage($bmp, 0, 0, $iw, $ih)
                $g2.Dispose()
                $bmp.Dispose()
            }
            # In memory, never a file: a screen can hold secrets, and a PNG left
            # in temp or in the worktree is a copy of them nobody asked for.
            $ms = New-Object System.IO.MemoryStream
            $out.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            $out.Dispose()
            Out-Json @{ ok = $true; width = $iw; height = $ih; physicalWidth = $sw; physicalHeight = $sh; png = [Convert]::ToBase64String($ms.ToArray()) }
        }
        'mouse_move' {
            [void](Move-To $req.x $req.y)
            # Read back in THIS process, microseconds after the move, and
            # converted into screenshot space. A second process a second later
            # races the person's own hand on the mouse -- measured 2026-09-24.
            $pt = New-Object SenkaDesktop+POINT
            [void][SenkaDesktop]::GetCursorPos([ref]$pt)
            Out-Json @{ ok = $true; x = [Math]::Round($pt.X * $scale, 2); y = [Math]::Round($pt.Y * $scale, 2) }
        }
        'click' {
            $button = if ($req.button) { [string]$req.button } else { 'left' }
            if (@('left', 'right', 'middle') -notcontains $button) { throw "unknown button: $button" }
            $p = Move-To $req.x $req.y
            $target = Get-Target ([SenkaDesktop]::RootAt($p[0], $p[1]))
            $twice = [bool]$req.double
            Assert-Sent ([SenkaDesktop]::Click($button, $twice)) ($(if ($twice) { 4 } else { 2 })) 'the click'
            Out-Json @{ ok = $true; target = $target }
        }
        'type' {
            $text = [string]$req.text
            if ($text -eq '') { throw 'text is empty' }
            $target = Get-Target ([SenkaDesktop]::GetForegroundWindow())
            $expected = 0
            foreach ($c in $text.ToCharArray()) { if ($c -ne "`r") { $expected += 2 } }
            Assert-Sent ([SenkaDesktop]::TypeText($text)) $expected 'the typing'
            Out-Json @{ ok = $true; characters = $text.Length; target = $target }
        }
        'key' {
            $parts = @(([string]$req.combo).Split('+') | Where-Object { $_.Trim() -ne '' })
            if ($parts.Count -eq 0) { throw 'combo is empty' }
            $mods = @(); $main = $null
            foreach ($p in $parts) {
                if ($modKeys -contains $p.Trim().ToLower()) { $mods += (Get-Vk $p) }
                elseif ($null -eq $main) { $main = Get-Vk $p }
                else { throw "more than one non-modifier key in: $($req.combo)" }
            }
            # A bare modifier ("alt") is pressed as the key itself.
            if ($null -eq $main) { $main = $mods[-1]; $mods = @($mods | Select-Object -First ($mods.Count - 1)) }
            $modArr = [uint16[]]@($mods)
            $target = Get-Target ([SenkaDesktop]::GetForegroundWindow())
            Assert-Sent ([SenkaDesktop]::Combo($modArr, $main)) (2 * $modArr.Length + 2) 'the key press'
            Out-Json @{ ok = $true; target = $target }
        }
        'scroll' {
            $dx = if ($null -ne $req.dx) { [int]$req.dx } else { 0 }
            $dy = if ($null -ne $req.dy) { [int]$req.dy } else { 0 }
            if ($dx -eq 0 -and $dy -eq 0) { throw 'dx and dy are both zero' }
            if ([Math]::Abs($dx) -gt 50 -or [Math]::Abs($dy) -gt 50) { throw 'scroll at most 50 notches at a time' }
            if ($null -ne $req.x -and $null -ne $req.y) { $p = Move-To $req.x $req.y }
            else {
                $cur = New-Object SenkaDesktop+POINT
                [void][SenkaDesktop]::GetCursorPos([ref]$cur)
                $p = @($cur.X, $cur.Y)
            }
            # The wheel goes to the window under the pointer.
            $target = Get-Target ([SenkaDesktop]::RootAt($p[0], $p[1]))
            $expected = [int]($dx -ne 0) + [int]($dy -ne 0)
            Assert-Sent ([SenkaDesktop]::Wheel($dx, $dy)) $expected 'the scroll'
            Out-Json @{ ok = $true; target = $target }
        }
        'cursor' {
            $pt = New-Object SenkaDesktop+POINT
            [void][SenkaDesktop]::GetCursorPos([ref]$pt)
            Out-Json @{ ok = $true; x = [Math]::Round($pt.X * $scale, 2); y = [Math]::Round($pt.Y * $scale, 2); physicalX = $pt.X; physicalY = $pt.Y; width = $iw; height = $ih }
        }
        'map' {
            # Internal, for tests: the coordinate arithmetic on a synthetic screen.
            $m = Get-Mapping ([int]$req.physicalWidth) ([int]$req.physicalHeight)
            $p = Map-Point $m $req.x $req.y
            Out-Json @{ ok = $true; factor = $m.factor; width = $m.width; height = $m.height; physicalX = $p[0]; physicalY = $p[1] }
        }
        'list_windows' {
            $wins = @([SenkaDesktop]::Windows() | ForEach-Object { @{ handle = $_[0]; title = $_[1]; pid = $_[2] } })
            Out-Json @{ ok = $true; windows = $wins }
        }
        'focus_window' {
            $want = [string]$req.title
            if ($want -eq '') { throw 'title is empty' }
            $match = [SenkaDesktop]::Windows() | Where-Object { $_[1].ToLower().Contains($want.ToLower()) } | Select-Object -First 1
            if ($null -eq $match) { throw "no visible window title contains: $want" }
            $h = [IntPtr]::new([long]$match[0])
            # Refused up front for an elevated window: focusing it would work,
            # and every keystroke after would then be silently dropped.
            [void](Get-Target $h)
            if ([SenkaDesktop]::IsIconic($h)) { [void][SenkaDesktop]::ShowWindow($h, 9) }
            [void][SenkaDesktop]::TapAlt()
            [void][SenkaDesktop]::SetForegroundWindow($h)
            Start-Sleep -Milliseconds 100
            # Read back, never assumed: Windows is allowed to refuse focus.
            if ([SenkaDesktop]::GetForegroundWindow() -ne $h) { throw "Windows refused to focus: $($match[1])" }
            Out-Json @{ ok = $true; title = $match[1] }
        }
        default { throw "unknown action: $($req.action)" }
    }
    }

    if (-not $serve) {
        Invoke-Request $req
        exit 0
    }

    [void][SenkaGuard]::Start($stdout)
    $inputs = @('mouse_move', 'click', 'type', 'key', 'scroll', 'focus_window', 'open')
    $script:paused = $false
    $lastInput = 0
    while ($null -ne ($line = $reader.ReadLine())) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        try {
            $req = $line | ConvertFrom-Json
            $isInput = $inputs -contains [string]$req.action
            if ($isInput) {
                if ([SenkaGuard]::Stopped) { throw 'STOPPED: the owner pressed Esc twice. Do nothing more on the screen until they ask again.' }
                if ($lastInput -gt 0 -and ([SenkaGuard]::Now() - $lastInput) -lt 30000 -and [SenkaGuard]::Travel -gt 80) { $script:paused = $true }
                if ($script:paused) { throw 'PAUSED: the person took the mouse. Ask them, and continue only after they say so.' }
            }
            Invoke-Request $req
            if ($isInput) { Start-Sleep -Milliseconds 20; [SenkaGuard]::ResetTravel(); $lastInput = [SenkaGuard]::Now() }
        } catch {
            Out-Json @{ ok = $false; error = $_.Exception.Message }
        }
    }
    exit 0
} catch {
    Out-Json @{ ok = $false; error = $_.Exception.Message }
    exit 1
}
