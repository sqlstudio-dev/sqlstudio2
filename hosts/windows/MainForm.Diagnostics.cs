using System.Diagnostics;
using Microsoft.Extensions.Logging;
using SQLStudio.Logging;

namespace EndlessControl.Windows;

internal sealed partial class MainForm
{
    private void ShowDiagnostics()
    {
        if (IsDisposed || !Enabled)
            return;

        using var dialog = new Form
        {
            Text = "Diagnostics · SQLStudio2",
            StartPosition = FormStartPosition.CenterParent,
            ClientSize = new Size(920, 540),
            MinimumSize = new Size(760, 420),
            ShowInTaskbar = false
        };
        var controls = new FlowLayoutPanel
        {
            Dock = DockStyle.Top,
            AutoSize = true,
            Padding = new Padding(6)
        };
        var actions = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            AutoSize = true,
            Padding = new Padding(6)
        };
        var preview = new TextBox
        {
            Dock = DockStyle.Fill,
            Multiline = true,
            ScrollBars = ScrollBars.Both,
            WordWrap = false,
            ReadOnly = true,
            AccessibleName = "Recent log entries"
        };
        dialog.Controls.AddRange([preview, controls, actions]);
        LoggingOptions settings = _logging.Options;
        var enabled = new CheckBox
        {
            Text = "Enable logging",
            Checked = settings.Enabled,
            AutoSize = true
        };
        var category = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            AccessibleName = "Category",
            Width = 190
        };
        category.Items.Add("Default level");
        foreach (string name in Diagnostics.Categories)
            category.Items.Add(name);

        var level = new ComboBox
        {
            DropDownStyle = ComboBoxStyle.DropDownList,
            AccessibleName = "Minimum level"
        };
        static Button Command(string text) => new()
        {
            Text = text,
            AutoSize = true
        };
        Button save = Command("Apply");
        controls.Controls.AddRange([enabled, category, level, save]);
        category.SelectedIndexChanged += (_, _) =>
        {
            level.Items.Clear();
            if (category.SelectedIndex > 0)
                level.Items.Add("Inherit");

            foreach (LogLevel value in Enum.GetValues<LogLevel>())
                level.Items.Add(value);

            level.SelectedItem = category.SelectedIndex == 0 ? settings.MinimumLevel :
                settings.Categories.TryGetValue(category.Text, out LogLevel selected) ? selected : "Inherit";
        };
        category.SelectedIndex = 0;

        async Task RunAsync(Action work)
        {
            controls.Enabled = actions.Enabled = false;
            try
            {
                await Task.Run(work);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
            {
                MessageBox.Show(dialog, error.Message, "Diagnostics", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            finally
            {
                controls.Enabled = actions.Enabled = true;
            }
        }

        dialog.FormClosing += (_, args) => args.Cancel = !actions.Enabled;
        save.Click += async (_, _) =>
        {
            var categories = new Dictionary<string, LogLevel>(settings.Categories);
            LogLevel minimum = settings.MinimumLevel;
            if (category.SelectedIndex == 0)
                minimum = (LogLevel)level.SelectedItem!;
            else if (level.SelectedItem is LogLevel selected)
                categories[category.Text] = selected;
            else
                categories.Remove(category.Text);

            LoggingOptions updated = settings with
            {
                Enabled = enabled.Checked,
                MinimumLevel = minimum,
                Categories = categories
            };
            await RunAsync(() =>
            {
                updated.Save(_settingsDirectory);
                _logging.Apply(updated);
                settings = updated;
            });
        };

        Button refresh = Command("Refresh");
        Button open = Command("Open folder");
        Button export = Command("Export ZIP…");
        Button clear = Command("Clear closed logs…");
        var status = new Label { AutoSize = true };
        actions.Controls.AddRange([refresh, open, export, clear, status]);
        async Task RefreshAsync()
        {
            string text = "";
            await RunAsync(() => text = _files.RecentEntries());
            preview.Text = text.Length == 0 ? "No logs yet." : text;
            status.Text = $"Dropped events: {_logging.Dropped}";
        }

        dialog.Shown += async (_, _) => await RefreshAsync();
        refresh.Click += async (_, _) => await RefreshAsync();
        open.Click += async (_, _) => await RunAsync(() =>
        {
            Directory.CreateDirectory(_files.Folder);
            Process.Start(new ProcessStartInfo(_files.Folder) { UseShellExecute = true })?.Dispose();
        });
        export.Click += async (_, _) =>
        {
            using var picker = new SaveFileDialog
            {
                Filter = "ZIP archive|*.zip",
                FileName = "SQLStudio2-logs.zip"
            };
            if (picker.ShowDialog(dialog) == DialogResult.OK)
                await RunAsync(() => _files.Export(picker.FileName));
        };
        clear.Click += async (_, _) =>
        {
            if (MessageBox.Show(dialog, "Delete all closed log files?", "Diagnostics", MessageBoxButtons.YesNo) != DialogResult.Yes)
                return;

            await RunAsync(() => _files.Cleanup(clear: true));
            await RefreshAsync();
        };
        dialog.ShowDialog(this);
    }
}
