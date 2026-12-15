using System;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

internal static class WindowDemo
{
    static StackPanel panel;
    static T Add<T>(T control, string id) where T : Control
    {
        // This fixture accepts UI Automation, never the interactive user's keyboard.
        control.Focusable = false;
        control.IsTabStop = false;
        AutomationProperties.SetAutomationId(control, id);
        panel.Children.Add(control);
        return control;
    }

    [STAThread]
    static void Main()
    {
        var app = new Application();
        panel = new StackPanel { Margin = new Thickness(12) };
        var window = new Window {
            Title = "Tunnel Remote / WPF test", Content = panel, Width = 320,
            SizeToContent = SizeToContent.Height, ShowActivated = false, Focusable = false
        };
        window.PreviewKeyDown += (_, e) => e.Handled = true;
        window.PreviewTextInput += (_, e) => e.Handled = true;
        var item = Add(new TextBox { Text = "Sample" }, "Item");
        var save = Add(new Button { Content = "Save" }, "Save");
        var result = new TextBlock { Text = "Ready" };
        AutomationProperties.SetAutomationId(result, "Result");
        panel.Children.Add(result);
        save.Click += delegate { result.Text = "Saved " + item.Text; };
        Add(new PasswordBox { Password = "private-example" }, "Password");
        Add(new TextBox { Text = "unshared-example" }, "Unshared");
        Add(new Button { Content = "Duplicate A" }, "Duplicate");
        Add(new Button { Content = "Duplicate B" }, "Duplicate");
        window.ContentRendered += delegate { Console.WriteLine("READY"); };
        new Thread(() => {
            while (Console.ReadLine() == "change")
            {
                app.Dispatcher.Invoke(new Action(() => item.Text = "Changed locally"));
                Console.WriteLine("CHANGED");
            }
            app.Dispatcher.Invoke(new Action(window.Close));
        }) { IsBackground = true }.Start();
        app.Run(window);
    }
}
