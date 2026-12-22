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

using SQLStudio.Logging;

namespace EndlessControl.Windows;

// Settings in the host: the main window's place and size, kept in workspace.json (WorkspaceStore).
internal sealed partial class MainForm
{
    private const string _mainWindowSection = "mainWindow";
    private static readonly Size _defaultClientSize = new(1120, 760);
    private readonly WorkspaceStore _workspace;
    private readonly System.Windows.Forms.Timer _geometryTimer = new() { Interval = 700 };
    private WindowGeometry? _savedGeometry;
    private bool _geometryReady;

    // Runs in the constructor, so the window first appears in its place.
    private void RestoreSettings()
    {
        if (WindowGeometry.Parse(_workspace.Load()[_mainWindowSection]) is { } geometry)
        {
            StartPosition = FormStartPosition.Manual;
            Bounds = WindowGeometry.Fit(geometry.Bounds, WorkingAreas());
            if (geometry.Maximized)
                WindowState = FormWindowState.Maximized;
            _savedGeometry = geometry;
            _logger.Record("GeometryRestored");
        }
        else
            StartPosition = FormStartPosition.CenterScreen;

        _geometryTimer.Tick += (_, _) =>
        {
            _geometryTimer.Stop();
            SaveGeometry();
        };
        Shown += (_, _) => _geometryReady = true;
        LocationChanged += (_, _) => GeometryChanged();
        SizeChanged += (_, _) => GeometryChanged();
    }

    private static IReadOnlyList<Rectangle> WorkingAreas() =>
        Screen.AllScreens.OrderByDescending(s => s.Primary).Select(s => s.WorkingArea).ToList();

    private void GeometryChanged()
    {
        if (!_geometryReady || WindowState == FormWindowState.Minimized)
            return;

        _geometryTimer.Stop();
        _geometryTimer.Start();
    }

    private void SaveGeometry()
    {
        if (!_geometryReady)
            return;

        bool maximized = WindowState == FormWindowState.Maximized ||
            (WindowState == FormWindowState.Minimized && _savedGeometry is { Maximized: true });
        var geometry = new WindowGeometry(WindowState == FormWindowState.Normal ? Bounds : RestoreBounds, maximized);
        if (geometry == _savedGeometry)
            return;

        if (_workspace.Save(_mainWindowSection, geometry.ToJson(Screen.FromRectangle(geometry.Bounds).DeviceName)))
            _savedGeometry = geometry;
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (e.Cancel)
            return;

        _geometryTimer.Stop();
        SaveGeometry();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _geometryTimer.Dispose();
            _assistant.Dispose();
            if (!_splash.IsDisposed)
                HideSplash();
            _splashFallback.Dispose();
        }
        base.Dispose(disposing);
    }
}
