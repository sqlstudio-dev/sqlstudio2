/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

namespace EndlessControl.Windows;

// The backend this window owns: started before the page loads, ended when the window closes. Start-up errors are shown
// natively, since the page may never load.
internal sealed partial class MainForm
{
    // The per-user config.json beside workspace.json; the backend reads and saves backend.port there.
    private static readonly string ConfigPath =
        Path.Combine(Path.GetDirectoryName(WorkspaceStore.ForCurrentUser().FilePath)!, "config.json");

    // Null for a development build without an installed backend: that backend is started separately.
    private readonly BackendLaunch? _backendLaunch = BackendLaunch.Resolve(ConfigPath);
    private BackendProcess? _backend;
    private Panel? _errorPanel;
    // Shows the app in the web view, once both the web view and the backend are ready.
    private Action? _showApp;
    // The document-start script that gives the page the running backend's address and credential.
    private string? _pageScriptId;

    /// <summary>Starts the owned backend; false, with the error shown in the window, when it cannot start.</summary>
    private async Task<bool> StartBackendAsync()
    {
        if (_backendLaunch is null) return true;
        try
        {
            var backend = await BackendProcess.StartAsync(_backendLaunch, BackendLaunch.ReadyTimeout());
            if (IsDisposed)
            {
                backend.Dispose();
                return false;
            }
            _backend = backend;
            _ = WatchBackendAsync(backend);
            if (backend.ConfigError is not null)
                ShowNotice($"SQLStudio2 is running on port {backend.Port}, but could not remember that port. {backend.ConfigError}");
            return true;
        }
        catch (BackendStartException ex)
        {
            if (!IsDisposed)
                ShowStartupError("SQLStudio2 could not start", ex.LogPath is null ? ex.Message : $"{ex.Message}\n\nDetails are in {ex.LogPath}");
            return false;
        }
    }

    private async Task WatchBackendAsync(BackendProcess backend)
    {
        await backend.Exited;
        if (IsDisposed || !ReferenceEquals(_backend, backend)) return;
        _backend = null;
        backend.Dispose();
        ShowStartupError("SQLStudio2 stopped working", "Its backend ended unexpectedly. Work that was not saved may be lost.");
    }

    private async void RetryBackend(Button retry)
    {
        retry.Enabled = false;
        retry.Text = "Starting…";
        if (!await StartBackendAsync() || IsDisposed) return;
        RemoveErrorPanel();
        await ShowAppAsync();
    }

    /// <summary>Shows the page. With an owned backend, the page first learns its address and credential, before any
    /// of its scripts run; a page shown again after a restart gets the new ones.</summary>
    private async Task ShowAppAsync()
    {
        var core = _webView.CoreWebView2;
        if (_pageScriptId is not null)
        {
            core.RemoveScriptToExecuteOnDocumentCreated(_pageScriptId);
            _pageScriptId = null;
        }
        if (_backend is not null && _trustedOrigin is not null)
            _pageScriptId = await core.AddScriptToExecuteOnDocumentCreatedAsync(_backend.PageScript(_trustedOrigin));
        _showApp?.Invoke();
    }

    private void RemoveErrorPanel()
    {
        if (_errorPanel is null) return;
        Controls.Remove(_errorPanel);
        _errorPanel.Dispose();
        _errorPanel = null;
        AcceptButton = null;
    }

    /// <summary>Covers the window with the problem and the ways on: try again, or close.</summary>
    private void ShowStartupError(string title, string message)
    {
        HideSplash();
        RemoveErrorPanel();
        var heading = new Label
        {
            Text = title, AutoSize = true, ForeColor = Color.White,
            Font = new Font(Font.FontFamily, 14f, FontStyle.Bold), Margin = new Padding(0, 0, 0, 12),
        };
        var detail = new Label
        {
            Text = message, AutoSize = true, MaximumSize = new Size(LogicalToDeviceUnits(560), 0),
            ForeColor = Color.Gainsboro, Margin = new Padding(0, 0, 0, 20),
        };
        var retry = new Button { Text = "Try again", AutoSize = true, UseVisualStyleBackColor = true };
        retry.Click += (_, _) => RetryBackend(retry);
        retry.Visible = _backendLaunch is not null;
        var close = new Button { Text = "Close", AutoSize = true, UseVisualStyleBackColor = true };
        close.Click += (_, _) => Close();
        var buttons = new FlowLayoutPanel { AutoSize = true, Margin = Padding.Empty };
        buttons.Controls.AddRange([retry, close]);
        var stack = new FlowLayoutPanel { FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoSize = true };
        stack.Controls.AddRange([heading, detail, buttons]);
        var panel = new Panel { Dock = DockStyle.Fill, BackColor = _surface };
        panel.Controls.Add(stack);
        void Center() => stack.Location = new Point(Math.Max(0, (panel.ClientSize.Width - stack.Width) / 2),
                                                    Math.Max(0, (panel.ClientSize.Height - stack.Height) / 2));
        panel.Resize += (_, _) => Center();
        stack.SizeChanged += (_, _) => Center();
        Controls.Add(panel);
        panel.BringToFront();
        _errorPanel = panel;
        Center();
        AcceptButton = retry.Visible ? retry : close;
        (retry.Visible ? retry : close).Focus();
    }

    /// <summary>A dismissible strip above the page, for problems that leave the app usable.</summary>
    private void ShowNotice(string text)
    {
        var bar = new Panel { Dock = DockStyle.Top, AutoSize = true, BackColor = Color.FromArgb(0x5c, 0x47, 0x12), Padding = new Padding(10, 6, 10, 6) };
        var dismiss = new Button { Text = "Dismiss", AutoSize = true, Dock = DockStyle.Right, UseVisualStyleBackColor = true };
        var label = new Label { Text = text, AutoSize = true, ForeColor = Color.White, Dock = DockStyle.Fill, Padding = new Padding(0, 4, 12, 4) };
        dismiss.Click += (_, _) =>
        {
            Controls.Remove(bar);
            bar.Dispose();
        };
        bar.Controls.Add(label);
        bar.Controls.Add(dismiss);
        Controls.Add(bar);
    }

    /// <summary>Brings this window forward when a second launch hands over to it.</summary>
    internal void ActivateFromSecondLaunch()
    {
        if (IsDisposed) return;
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        var backend = _backend;
        _backend = null;
        backend?.Dispose();
        _assistant.Dispose();
        base.OnFormClosed(e);
    }
}
