using System;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Media;

internal sealed class Notebook
{
    readonly Window sheet;
    readonly TextBox draft;
    readonly Button post;
    readonly ScrollViewer pages;
    readonly StackPanel entries;
    readonly Action<string> send;
    bool closing, opened;

    internal bool Visible { get { return sheet.IsVisible; } }

    internal Notebook(Window panel, Action<string> send)
    {
        this.send = send;
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Notebook.xaml"))
            sheet = (Window)XamlReader.Load(stream);
        sheet.Resources["Sans"] = panel.Resources["Sans"];
        sheet.Icon = panel.Icon;
        var area = SystemParameters.WorkArea;
        sheet.Width = Math.Min(sheet.Width, area.Width);
        sheet.Height = Math.Min(sheet.Height, area.Height);
        sheet.Left = area.Right - sheet.Width;
        sheet.Top = area.Bottom - sheet.Height;
        draft = (TextBox)sheet.FindName("Draft");
        post = (Button)sheet.FindName("Post");
        pages = (ScrollViewer)sheet.FindName("Pages");
        entries = (StackPanel)sheet.FindName("Entries");
        ((FrameworkElement)sheet.FindName("Grip")).MouseLeftButtonDown += delegate { sheet.DragMove(); };
        ((Button)sheet.FindName("HideBook")).Click += delegate { sheet.Hide(); };
        sheet.Closing += (sender, e) => {
            if (!closing) { e.Cancel = true; sheet.Hide(); }
        };
        sheet.PreviewKeyDown += (sender, e) => {
            if (e.Key == Key.Escape) { e.Handled = true; sheet.Hide(); }
        };
        draft.TextChanged += delegate {
            post.IsEnabled = !String.IsNullOrWhiteSpace(draft.Text) && draft.Text.Length <= draft.MaxLength &&
                !System.Text.RegularExpressions.Regex.IsMatch(draft.Text, @"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]");
        };
        draft.PreviewKeyDown += (sender, e) => {
            if (e.Key == Key.Enter && Keyboard.Modifiers == ModifierKeys.None) {
                e.Handled = true;
                Submit();
            }
        };
        post.Click += delegate { Submit(); };
    }

    void Submit()
    {
        if (!post.IsEnabled) return;
        send(draft.Text);
        draft.Clear();
        draft.Focus();
    }

    internal void Open()
    {
        opened = true;
        sheet.Show();
        sheet.Activate();
        draft.Focus();
        pages.ScrollToEnd();
    }

    internal void AgentAccess(bool enabled)
    {
        var label = (TextBlock)sheet.FindName("BookAccess");
        label.Text = enabled ? "Доступ у агента" : "Tunnel";
        label.ToolTip = enabled ? "Агент MCP может читать все записи и писать в блокнот." : null;
    }

    internal void Append(string author, string text, bool mine, bool quiet)
    {
        ((TextBlock)sheet.FindName("EmptyBook")).Visibility = Visibility.Collapsed;
        bool follow = mine || !Visible || pages.ScrollableHeight - pages.VerticalOffset < 4;
        var entry = new StackPanel();
        string who = author == "agent" ? "Агент MCP" : author == "host" ? "Хост" : "Клиент";
        entry.Children.Add(new TextBlock {
            Text = who + (mine ? " · вы" : "") + "     " + DateTime.Now.ToString("HH:mm"),
            FontSize = 12, FontWeight = FontWeights.SemiBold, Height = 23,
            Padding = new Thickness(0, 4, 0, 0),
            Foreground = new SolidColorBrush(author == "agent" ? Color.FromRgb(126, 54, 133) :
                mine ? Color.FromRgb(116, 84, 37) : Color.FromRgb(49, 88, 125))
        });
        var body = new TextBox {
            IsReadOnly = true, IsTabStop = false, TextWrapping = TextWrapping.Wrap, Text = text,
            Foreground = sheet.Foreground, Background = Brushes.Transparent, BorderThickness = new Thickness(0),
            Padding = new Thickness(0), Margin = new Thickness(-2, 0, 0, 0)
        };
        TextBlock.SetLineHeight(body, 23);
        entry.Children.Add(body);
        entries.Children.Add(entry);
        if (entries.Children.Count > 200) entries.Children.RemoveAt(0);
        // ShowActivated is false. Once dismissed, only a local click brings it back.
        if (!mine && !quiet && !opened) {
            opened = true;
            sheet.Show();
        }
        if (follow) pages.ScrollToEnd();
    }

    internal void Close()
    {
        closing = true;
        sheet.Close();
    }
}
