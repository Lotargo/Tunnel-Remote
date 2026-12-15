using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

// Synthetic acceptance target. No global input listeners, no network, no real data.
internal class ComputerDemo
{
    [STAThread]
    static void Main()
    {
        if (Environment.MachineName != "WIN-TUNNEL-LAB") throw new InvalidOperationException("Run inside the Windows lab only.");
        Application.EnableVisualStyles();
        var form = new Form { Text = "Computer Use | VM test", StartPosition = FormStartPosition.Manual,
            Location = new Point(100, 220), ClientSize = new Size(600, 400), Font = new Font("Segoe UI", 13) };
        var field = new TextBox { Left = 50, Top = 45, Width = 475 };
        var button = new Button { Left = 50, Top = 100, Width = 260, Height = 50, Text = "Save" };
        var result = new Label { Left = 50, Top = 160, Width = 475, Height = 45, Text = "Ready" };
        var pad = new Panel { Left = 50, Top = 220, Width = 475, Height = 140, BackColor = Color.LightBlue };
        var status = new Label { Left = 65, Top = 30, Width = 350, Height = 70, Text = "Drag or scroll here" };
        button.Click += delegate { result.Text = "Saved: " + field.Text; };
        pad.MouseDown += delegate { pad.Capture = true; };
        pad.MouseUp += (s,e) => { pad.Capture = false; status.Text = "Drag end: " + e.X + "," + e.Y; };
        form.MouseWheel += (s,e) => status.Text = "Wheel: " + e.Delta;
        pad.Controls.Add(status);
        form.Controls.AddRange(new Control[]{ field, button, result, pad });
        form.Shown += delegate { File.WriteAllText("demo.pid", System.Diagnostics.Process.GetCurrentProcess().Id.ToString()); };
        Application.Run(form);
    }
}
