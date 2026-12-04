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

using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace EndlessControl.Windows;

internal static class Program
{
    [STAThread]
    private static void Main()
    {
        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm());
    }
}

internal sealed partial class MainForm : Form
{
    private const string PackagedHost = "appassets.example";
    // The web app is always dark (web/src/console.css); the native frame matches it so nothing flashes white.
    private static readonly Color Surface = Color.FromArgb(0x1e, 0x1e, 0x1e);

    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Surface };

    // The only origin the web view may show: the packaged app, or a local development server named by
    // ENDLESS_CONTROL_WEB_URL. Navigation anywhere else is blocked or sent to the system browser.
    private Uri? _trustedOrigin;
    private AssistantPipe _assistant = new();

    public MainForm()
    {
        Text = "Endless Control";
        BackColor = Surface;
        MinimumSize = new Size(720, 520);
        ClientSize = DefaultClientSize;
        Controls.Add(_webView);
        RestoreSettings();
        Shown += LoadWebPageAsync;
    }

    private bool IsTrusted(string? address) =>
        _trustedOrigin is not null && Uri.TryCreate(address, UriKind.Absolute, out var uri) &&
        uri.Scheme == _trustedOrigin.Scheme && uri.IdnHost == _trustedOrigin.IdnHost && uri.Port == _trustedOrigin.Port;

    private static void OpenLinkOutside(string address)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps) return;
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true })?.Dispose();
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            Trace.TraceError($"Could not open the link in the browser: {ex.Message}");
        }
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        // DWMWA_USE_IMMERSIVE_DARK_MODE: a dark caption and buttons to match the page.
        var enabled = 1;
        _ = DwmSetWindowAttribute(Handle, 20, ref enabled, sizeof(int));
    }

    private async void LoadWebPageAsync(object? sender, EventArgs e)
    {
        var pagePath = Path.Combine(AppContext.BaseDirectory, "web", "dist", "index.html");
        var developmentUrl = Environment.GetEnvironmentVariable("ENDLESS_CONTROL_WEB_URL");
        if (string.IsNullOrWhiteSpace(developmentUrl) && !File.Exists(pagePath))
        {
            MessageBox.Show(this, "Build the React app first with `npm --prefix web run build`.",
                "Web app not found", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }

        try
        {
            await _webView.EnsureCoreWebView2Async();
            _webView.CoreWebView2.ProcessFailed += (_, failure) =>
            {
                if (failure.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited or CoreWebView2ProcessFailedKind.RenderProcessExited)
                {
                    _assistant.Dispose();
                    _assistant = new();
                }
            };
            _webView.CoreWebView2.WebMessageReceived += async (_, message) =>
            {
                if (!IsTrusted(message.Source)) return;
                string text;
                try { text = message.TryGetWebMessageAsString(); }
                catch (ArgumentException) { return; }
                const string channel = "endless.assistant:";
                if (!text.StartsWith(channel, StringComparison.Ordinal)) return;
                var pipe = _assistant;
                string reply;
                try { reply = await pipe.RequestAsync(text[channel.Length..]); }
                catch (Exception) { reply = "{\"error\":\"transport_unavailable\"}"; }
                if (!IsDisposed && ReferenceEquals(pipe, _assistant) && IsTrusted(_webView.Source?.AbsoluteUri))
                    _webView.CoreWebView2.PostWebMessageAsString(channel + reply);
            };
            _webView.CoreWebView2.NavigationStarting += (_, navigation) =>
            {
                if (IsTrusted(navigation.Uri))
                {
                    _assistant.Dispose();
                    _assistant = new();
                    return;
                }
                navigation.Cancel = true;
                OpenLinkOutside(navigation.Uri);
            };
            // Links that would open a new window go to the system browser instead.
            _webView.CoreWebView2.NewWindowRequested += (_, request) =>
            {
                request.Handled = true;
                OpenLinkOutside(request.Uri);
            };
            if (!string.IsNullOrWhiteSpace(developmentUrl))
            {
                // A development server runs on this computer; the host never shows a remote page as the app.
                if (!Uri.TryCreate(developmentUrl, UriKind.Absolute, out var uri) ||
                    (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) || !uri.IsLoopback)
                    throw new InvalidOperationException("ENDLESS_CONTROL_WEB_URL must be an HTTP or HTTPS URL on this computer (localhost).");
                _trustedOrigin = new Uri(uri.GetLeftPart(UriPartial.Authority));
                _webView.CoreWebView2.Navigate(uri.AbsoluteUri);
                return;
            }
            _trustedOrigin = new Uri("https://" + PackagedHost);
            _webView.CoreWebView2.SetVirtualHostNameToFolderMapping(
                PackagedHost,
                Path.GetDirectoryName(pagePath)!,
                CoreWebView2HostResourceAccessKind.DenyCors);
            _webView.CoreWebView2.Navigate($"https://{PackagedHost}/index.html");
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, $"WebView2 could not start:\n\n{ex.Message}",
                "Unable to display the React app", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }
}
