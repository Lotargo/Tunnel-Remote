using System;
using System.Runtime.InteropServices;
using System.Windows;
using Drawing = System.Drawing;
using Forms = System.Windows.Forms;

internal sealed partial class App
{
    Forms.NotifyIcon tray;
    Forms.ContextMenuStrip trayMenu;
    Forms.ToolStripMenuItem trayState, trayStop, trayWorkspace;
    Drawing.Icon idleIcon, activeIcon;
    WindowState restoreState = WindowState.Normal;
    bool inTray, restoreManager;

    [DllImport("user32.dll")]
    static extern bool DestroyIcon(IntPtr icon);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string className, string title);

    static Drawing.Icon TrayIcon(bool active)
    {
        using (var bitmap = new Drawing.Bitmap(32,32))
        using (var g = Drawing.Graphics.FromImage(bitmap))
        using (var pen = new Drawing.Pen(Drawing.Color.White,2.5f)) {
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.FillEllipse(Drawing.Brushes.Black,0,0,32,32);
            g.DrawEllipse(pen,4,7,15,18);
            g.DrawEllipse(pen,13,7,15,18);
            if (active) {
                g.FillEllipse(Drawing.Brushes.Black,17,17,15,15);
                g.FillEllipse(Drawing.Brushes.MediumSpringGreen,19,19,11,11);
            }
            IntPtr h = bitmap.GetHicon();
            try { return (Drawing.Icon)Drawing.Icon.FromHandle(h).Clone(); }
            finally { DestroyIcon(h); }
        }
    }

    void SetupTray()
    {
        idleIcon = TrayIcon(false);
        activeIcon = TrayIcon(true);
        trayMenu = new Forms.ContextMenuStrip();
        trayState = new Forms.ToolStripMenuItem { Enabled = false };
        trayMenu.Items.Add(trayState);
        trayMenu.Items.Add("Открыть Tunnel Remote", null, delegate { RestorePanel(); });
        trayWorkspace = new Forms.ToolStripMenuItem("Открыть окно агента", null, delegate { OpenWorkspace(); });
        trayMenu.Items.Add(trayWorkspace);
        trayStop = new Forms.ToolStripMenuItem("Отключить");
        trayStop.Click += delegate {
            if (running && !quitting) Send(new { action = "stop" });
        };
        trayMenu.Items.Add(trayStop);
        trayMenu.Items.Add(new Forms.ToolStripSeparator());
        trayMenu.Items.Add("Выход", null, delegate { window.Close(); });
        tray = new Forms.NotifyIcon { ContextMenuStrip = trayMenu };
        tray.MouseClick += (s,e) => {
            if (e.Button == Forms.MouseButtons.Left) RestorePanel();
        };
        UpdateTray();
        window.StateChanged += delegate {
            if (quitting) return;
            if (window.WindowState != WindowState.Minimized) {
                restoreState = window.WindowState;
                return;
            }
            // Leave ordinary taskbar minimization available without Explorer.
            if (FindWindow("Shell_TrayWnd", null) == IntPtr.Zero || !tray.Visible) return;
            inTray = true;
            restoreManager = managerWindow != null && managerWindow.IsVisible;
            if (restoreManager) managerWindow.Hide();
            window.Hide();
        };
    }

    void RestorePanel()
    {
        if (quitting) return;
        bool manager = inTray && restoreManager;
        inTray = restoreManager = false;
        if (!window.IsVisible) window.Show();
        if (window.WindowState == WindowState.Minimized) window.WindowState = restoreState;
        if (manager && managerWindow != null) managerWindow.Show();
        window.Activate();
    }

    void UpdateTray()
    {
        if (tray == null || quitting) return;
        bool verify = state == "verify";
        bool active = state == "connected" || state == "streaming" ||
                      state == "phoneReady" || state == "bridgeActive";
        string text = state == "unavailable" ? "Модуль недоступен" :
            verify ? "Сверьте код" : reviewToken != null ? "Нужно подтверждение" :
            active ? (phone ? "Телефон подключён" : serving ? "Хост · доступ разрешён" : "Клиент подключён") :
            running ? "Ожидание подключения" : "Нет подключения";
        tray.Text = "Tunnel Remote · " + text;
        trayState.Text = text;
        tray.Icon = active ? activeIcon : idleIcon;
        trayStop.Enabled = running;
        trayWorkspace.Visible = !String.IsNullOrEmpty(workspaceUrl);
        trayStop.Text = verify ? "Отклонить" : "Отключить";
    }

    void DisposeTray()
    {
        if (tray == null) return;
        tray.Visible = false;
        tray.Dispose();
        tray = null;
        trayMenu.Dispose();
        idleIcon.Dispose();
        activeIcon.Dispose();
    }
}
