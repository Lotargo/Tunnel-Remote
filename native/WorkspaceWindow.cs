using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

// The session owns this window. Hiding it leaves the WebView, its socket and
// in-progress chats alive; ending the session disposes the private view.
internal sealed class WorkspaceWindow : Window
{
    readonly Uri address;
    readonly Grid layout = new Grid();
    WebView2 view;
    bool ended, initializing, fullScreen;
    bool dark = true;
    WindowState previousState;

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    public WorkspaceWindow(Uri address)
    {
        this.address = address;
        Title = "Рабочая область · Tunnel Remote";
        Width = Math.Min(1280, SystemParameters.WorkArea.Width);
        Height = Math.Min(840, SystemParameters.WorkArea.Height);
        MinWidth = 640;
        MinHeight = 480;
        WindowStartupLocation = WindowStartupLocation.CenterScreen;
        Content = layout;
        SourceInitialized += delegate { SetTheme(dark); };
        Closing += OnClosing;
        Loaded += delegate { if (view == null && !initializing) InitializeView(); };
    }

    static int ColorRef(Color color)
    {
        return color.R | (color.G << 8) | (color.B << 16);
    }

    void SetTheme(bool useDark)
    {
        if (ended) return;
        dark = useDark;
        var background = dark ? Color.FromRgb(23, 24, 29) : Color.FromRgb(249, 249, 249);
        var foreground = dark ? Color.FromRgb(206, 206, 203) : Color.FromRgb(13, 13, 13);
        var border = dark ? Color.FromRgb(47, 48, 53) : Color.FromRgb(223, 223, 223);
        Background = new SolidColorBrush(background);
        Foreground = new SolidColorBrush(foreground);
        if (view != null) view.DefaultBackgroundColor = System.Drawing.Color.FromArgb(background.R, background.G, background.B);
        IntPtr handle = new WindowInteropHelper(this).Handle;
        if (handle == IntPtr.Zero) return;
        int mode = dark ? 1 : 0;
        if (DwmSetWindowAttribute(handle, 20, ref mode, sizeof(int)) != 0)
            DwmSetWindowAttribute(handle, 19, ref mode, sizeof(int));
        int caption = ColorRef(background), text = ColorRef(foreground), edge = ColorRef(border);
        DwmSetWindowAttribute(handle, 35, ref caption, sizeof(int));
        DwmSetWindowAttribute(handle, 36, ref text, sizeof(int));
        DwmSetWindowAttribute(handle, 34, ref edge, sizeof(int));
    }

    public void ShowWindow()
    {
        if (ended) return;
        if (!IsVisible) Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
    }

    void OnClosing(object sender, CancelEventArgs e)
    {
        if (ended) return;
        e.Cancel = true;
        Hide();
    }

    void Status(string text, bool retry)
    {
        layout.Children.Clear();
        var panel = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center, MaxWidth = 460, Margin = new Thickness(24) };
        panel.Children.Add(new TextBlock { Text = text, Foreground = Foreground, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center, FontSize = 15 });
        if (retry) {
            var button = new Button { Content = "Повторить", Margin = new Thickness(0, 16, 0, 0), Padding = new Thickness(12, 8, 12, 8), HorizontalAlignment = HorizontalAlignment.Center };
            button.Click += delegate { InitializeView(); };
            panel.Children.Add(button);
        }
        layout.Children.Add(panel);
    }

    async void InitializeView()
    {
        if (ended || initializing || view != null) return;
        initializing = true;
        Status("Открываем рабочую область…", false);
        WebView2 browser = null;
        try {
            var root = Environment.GetEnvironmentVariable("TUNNEL_REMOTE_DATA_DIR");
            if (String.IsNullOrEmpty(root))
                root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TunnelRemote");
            var data = Path.GetFullPath(Path.Combine(root, "WebView2"));
            var environment = await CoreWebView2Environment.CreateAsync(null, data);
            if (ended) return;
            browser = new WebView2();
            view = browser;
            SetTheme(dark);
            layout.Children.Clear();
            layout.Children.Add(browser);
            await browser.EnsureCoreWebView2Async(environment);
            if (ended) return;
            var core = browser.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e) {
                Uri target;
                e.Cancel = !Uri.TryCreate(e.Uri, UriKind.Absolute, out target) || target.AbsoluteUri != address.AbsoluteUri;
            };
            core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; };
            core.ContainsFullScreenElementChanged += delegate { FullScreen(core.ContainsFullScreenElement); };
            core.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e) {
                if (e.Source != address.AbsoluteUri) return;
                if (e.WebMessageAsJson == "\"theme:dark\"") SetTheme(true);
                else if (e.WebMessageAsJson == "\"theme:light\"") SetTheme(false);
            };
            await core.AddScriptToExecuteOnDocumentCreatedAsync("Object.defineProperty(window,'__tunnelRemoteDesktop',{value:true});");
            if (!ended) core.Navigate(address.AbsoluteUri);
        } catch {
            if (!ended) {
                if (browser != null) browser.Dispose();
                view = null;
                Status("Не удалось запустить рабочую область. Проверьте наличие Microsoft Edge WebView2 Runtime и повторите попытку.", true);
            }
        } finally { initializing = false; }
    }

    void FullScreen(bool value)
    {
        if (ended || fullScreen == value) return;
        fullScreen = value;
        if (value) {
            previousState = WindowState;
            WindowStyle = WindowStyle.None;
            WindowState = WindowState.Maximized;
        } else {
            WindowStyle = WindowStyle.SingleBorderWindow;
            WindowState = previousState;
            SetTheme(dark);
        }
    }

    public void EndSession()
    {
        if (ended) return;
        ended = true;
        if (view != null) { view.Dispose(); view = null; }
        Close();
    }
}
