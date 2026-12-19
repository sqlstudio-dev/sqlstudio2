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
        // The app's own taskbar identity, so its button shows the app's icon and does not group under dotnet.exe when
        // the debugger starts the host as "dotnet WindowsHost.dll". Failing to set it only affects grouping.
        _ = SetCurrentProcessExplicitAppUserModelID("com.endlesscontrol.desktop");
        // A second launch brings the running window forward instead of starting another backend on the same data.
        using var instance = SingleInstance.TryClaim(UserFolders.InstanceName(UserFolders.Roaming));
        if (instance is null) return;
        ApplicationConfiguration.Initialize();
        var form = new MainForm();
        instance.OnActivated(() =>
        {
            try { form.BeginInvoke(form.ActivateFromSecondLaunch); }
            catch (InvalidOperationException) { /* The window is closing or not created yet. */ }
        });
        Application.Run(form);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);
}

internal sealed partial class MainForm : Form
{
    private const string PackagedHost = "appassets.example";
    // The page's background in its dark and light themes (web/src/console.css). The app starts dark; the page then
    // reports its theme and the native frame follows, so nothing flashes in the other colour.
    private static readonly Color Surface = Color.FromArgb(0x1e, 0x1e, 0x1e);
    private static readonly Color LightSurface = Color.White;

    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Surface };
    // The start-up splash, shown natively until the page paints its own identical splash (web/src/components/ui/SplashScreen.tsx).
    private readonly PictureBox _splash = new() { Dock = DockStyle.Fill, BackColor = Surface, SizeMode = PictureBoxSizeMode.CenterImage };
    private readonly System.Windows.Forms.Timer _splashFallback = new() { Interval = 15000 };
    // The splash at CSS pixel size: the page shows it 574 x 339 CSS pixels, centered, so both line up at any DPI.
    private static readonly Size SplashCssSize = new(574, 339);

    // The only origin the web view may show: the packaged app, or a local development server named by
    // ENDLESS_CONTROL_WEB_URL. Navigation anywhere else is blocked or sent to the system browser.
    private Uri? _trustedOrigin;
    private AssistantPipe _assistant = new();

    public MainForm()
    {
        Text = "SQLStudio2";
        BackColor = Surface;
        MinimumSize = new Size(720, 520);
        ClientSize = DefaultClientSize;
        Icon = LoadAppIcon();
        Controls.Add(_webView);
        Controls.Add(_splash);
        _splash.BringToFront();
        _splashFallback.Tick += (_, _) => HideSplash();
        RestoreSettings();
        Shown += LoadWebPageAsync;
    }

    // The product icon embedded in this assembly. Not the icon of the running executable: under the debugger that is
    // dotnet.exe (the host is started as "dotnet WindowsHost.dll"), which would show the .NET logo.
    private static Icon? LoadAppIcon()
    {
        using var stream = typeof(MainForm).Assembly.GetManifestResourceStream("SqlStudio.ico");
        return stream is null ? null : new Icon(stream);
    }

    /// <summary>The splash image from the packaged web app, scaled to the window's DPI; none when it is not there.</summary>
    private void ShowSplash()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "web", "dist", "splash@2x.png");
        if (!File.Exists(path))
        {
            HideSplash();
            return;
        }
        try
        {
            using var source = Image.FromFile(path);
            var size = new Size(SplashCssSize.Width * DeviceDpi / 96, SplashCssSize.Height * DeviceDpi / 96);
            var scaled = new Bitmap(size.Width, size.Height);
            using (var graphics = Graphics.FromImage(scaled))
            {
                graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                graphics.DrawImage(source, new Rectangle(Point.Empty, size));
            }
            _splash.Image = scaled;
            _splashFallback.Start();
        }
        catch (Exception ex) when (ex is OutOfMemoryException or IOException or ArgumentException)
        {
            Trace.TraceError($"The splash image could not be shown: {ex.Message}");
            HideSplash();
        }
    }

    /// <summary>Removes the native splash: the page shows its own now, or it never will (navigation failed, fallback timeout).</summary>
    private void HideSplash()
    {
        _splashFallback.Stop();
        if (_splash.IsDisposed) return;
        var image = _splash.Image;
        Controls.Remove(_splash);
        _splash.Dispose();
        image?.Dispose();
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
        UseDarkCaption(true);
    }

    // DWMWA_USE_IMMERSIVE_DARK_MODE: a dark or light caption and buttons to match the page.
    private void UseDarkCaption(bool dark)
    {
        var enabled = dark ? 1 : 0;
        _ = DwmSetWindowAttribute(Handle, 20, ref enabled, sizeof(int));
    }

    /// <summary>Follows the page's colour theme (web/src/settings/theme.ts): caption, window and web view background.</summary>
    private void ApplyTheme(bool dark)
    {
        var surface = dark ? Surface : LightSurface;
        UseDarkCaption(dark);
        BackColor = surface;
        _webView.DefaultBackgroundColor = surface;
        if (!_splash.IsDisposed) _splash.BackColor = surface;
    }

    partial void StartPageTests(Exception? startupError);

    private async void LoadWebPageAsync(object? sender, EventArgs e)
    {
        ShowSplash();
        var pagePath = Path.Combine(AppContext.BaseDirectory, "web", "dist", "index.html");
        var developmentUrl = Environment.GetEnvironmentVariable("ENDLESS_CONTROL_WEB_URL");
        if (string.IsNullOrWhiteSpace(developmentUrl) && !File.Exists(pagePath))
        {
            HideSplash();
            MessageBox.Show(this, "Build the React app first with `npm --prefix web run build`.",
                "Web app not found", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }

        // The backend starts while WebView2 does; the page is shown once both are ready.
        var backendStarted = StartBackendAsync();
        try
        {
            // The profile lives in the user's local folder; the default, beside the executable, is read-only once installed.
            // WEBVIEW2_USER_DATA_FOLDER, when set (debugging), takes precedence. The profile of earlier builds comes along once.
            if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER")))
            {
                var profile = await Task.Run(() => WebViewProfile.Prepare(
                    Path.Combine(UserFolders.Local, "WebView2"), Path.Combine(UserFolders.PreviousLocal, "WebView2")));
                _webView.CreationProperties = new CoreWebView2CreationProperties { UserDataFolder = profile };
            }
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
                if (text == "endless.host:splash-shown")
                {
                    HideSplash();
                    return;
                }
                if (text is "endless.host:theme-dark" or "endless.host:theme-light")
                {
                    ApplyTheme(text == "endless.host:theme-dark");
                    return;
                }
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
            // A page that fails to load never paints its splash; the native one gives way to WebView2's error page.
            _webView.CoreWebView2.NavigationCompleted += (_, completed) => { if (!completed.IsSuccess) HideSplash(); };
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
                _showApp = () => _webView.CoreWebView2.Navigate(uri.AbsoluteUri);
            }
            else
            {
                _trustedOrigin = new Uri("https://" + PackagedHost);
                _webView.CoreWebView2.SetVirtualHostNameToFolderMapping(
                    PackagedHost,
                    Path.GetDirectoryName(pagePath)!,
                    CoreWebView2HostResourceAccessKind.DenyCors);
                _showApp = () => _webView.CoreWebView2.Navigate($"https://{PackagedHost}/index.html");
            }
            if (await backendStarted)
            {
                await ShowAppAsync();
                StartPageTests(null);
            }
        }
        catch (Exception ex)
        {
            StartPageTests(ex);
            HideSplash();
            MessageBox.Show(this, $"WebView2 could not start:\n\n{ex.Message}",
                "Unable to display the React app", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
        }
    }
}
