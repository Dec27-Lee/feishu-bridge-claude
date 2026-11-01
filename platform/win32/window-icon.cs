// Give the config page's app window a proper taskbar icon - and keep it alive.
//
// Why: Chromium builds an app window's icon from the page favicon taken at 16x16 and lets
// Windows scale it up to 48 for the taskbar, so the taskbar always shows a 16px bitmap
// blown up 3x. (Verified by swapping only the 16px frame: the taskbar icon followed it;
// supplying an extra-crisp 48px frame changed nothing.)
//
// HICON handles belong to the process that created them. Set them from a helper that then
// exits, and Windows drops the window icon as soon as that process dies - so this helper
// stays around (idle, ~8MB) until the window closes, then exits by itself.
//
// Keep this file ASCII only: csc reads source using the system code page.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class WindowIcon
{
    delegate bool EnumProc(IntPtr h, IntPtr l);

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr LoadImage(IntPtr inst, string name, uint type, int cx, int cy, uint flags);

    const int WM_SETICON = 0x0080;
    const int WM_GETICON = 0x007F;
    const uint IMAGE_ICON = 1;
    const uint LR_LOADFROMFILE = 0x0010;

    static IntPtr Find(int pid, string title)
    {
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h) || GetWindowTextLength(h) == 0) return true;
            bool hit;
            if (pid > 0)
            {
                uint owner;
                GetWindowThreadProcessId(h, out owner);
                hit = owner == (uint)pid;
            }
            else
            {
                var sb = new StringBuilder(512);
                GetWindowTextW(h, sb, 512);
                hit = sb.ToString() == title;
            }
            if (hit) { found = h; return false; }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    static int Main(string[] args)
    {
        // usage: window-icon.exe <owner pid | 0> <window title> <icon.ico>
        // pid 不一定靠谱：Edge 起窗口时可能先起一个中转进程再拉真正那个，spawn 拿到的
        // pid 可能是已经退出的中转进程，这时退回按窗口标题找（标题就在页面 <title> 里）。
        if (args.Length < 3) return 2;
        int pid;
        if (!int.TryParse(args[0], out pid)) pid = 0;
        string title = args[1];
        string ico = args[2];

        IntPtr h = IntPtr.Zero;
        var until = DateTime.UtcNow.AddSeconds(20);
        while (h == IntPtr.Zero && DateTime.UtcNow < until)
        {
            h = Find(pid, title);
            if (h == IntPtr.Zero) h = Find(0, title);
            if (h == IntPtr.Zero) Thread.Sleep(300);
        }
        if (h == IntPtr.Zero) return 0;

        // 48px is what the taskbar asks for at 150% scaling; 32/24/16 cover other spots.
        IntPtr big = LoadImage(IntPtr.Zero, ico, IMAGE_ICON, 48, 48, LR_LOADFROMFILE);
        IntPtr mid = LoadImage(IntPtr.Zero, ico, IMAGE_ICON, 32, 32, LR_LOADFROMFILE);
        if (big == IntPtr.Zero) return 0;

        // Chromium 抓到 favicon 之后会再设一次自己的图标，可能盖掉我们设的。
        // 所以不只是设一次：每两秒看一眼当前图标是不是我们那个，不是就再设回去。
        while (IsWindow(h))
        {
            IntPtr current = SendMessage(h, WM_GETICON, (IntPtr)1, IntPtr.Zero);   // ICON_BIG
            if (current != big)
            {
                SendMessage(h, WM_SETICON, (IntPtr)1, big);    // ICON_BIG - 任务栏、Alt+Tab
                SendMessage(h, WM_SETICON, (IntPtr)0, mid != IntPtr.Zero ? mid : big);   // ICON_SMALL
            }
            // 句柄属于本进程，进程一退窗口图标就失效，所以这里一直陪着窗口
            Thread.Sleep(2000);
        }
        return 0;
    }
}
