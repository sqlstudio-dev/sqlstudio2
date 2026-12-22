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

using System.Text.Json.Nodes;

namespace EndlessControl.Windows;

/// <summary>The main window's remembered place: the `mainWindow` section of workspace.json.</summary>
internal readonly record struct WindowGeometry(Rectangle Bounds, bool Maximized)
{
    // How much of the title bar must be on a display for the window to count as reachable.
    private const int _titleHeight = 32;
    private const int _reachableWidth = 120;

    /// <summary>Reads the section; null when it is missing or not plausible.</summary>
    internal static WindowGeometry? Parse(JsonNode? section)
    {
        if (section is not JsonObject o || Number(o["x"]) is not { } x || Number(o["y"]) is not { } y ||
            Number(o["width"]) is not { } width || Number(o["height"]) is not { } height || width < 100 || height < 100)
        {
            return null;
        }

        return new(new Rectangle(x, y, width, height), o["maximized"] is JsonValue m && m.TryGetValue<bool>(out bool maximized) && maximized);
    }

    private static int? Number(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<double>(out double n) && Math.Abs(n) <= 100_000 ? (int)Math.Round(n) : null;

    internal JsonObject ToJson(string monitor) => new()
    {
        ["x"] = Bounds.X,
        ["y"] = Bounds.Y,
        ["width"] = Bounds.Width,
        ["height"] = Bounds.Height,
        ["maximized"] = Maximized,
        ["monitor"] = monitor,
    };

    /// <summary>
    /// Bounds that can be used on these displays (the first is the primary one). A window whose title bar is on a
    /// display stays where it was; one from a disconnected display moves into the primary one.
    /// </summary>
    internal static Rectangle Fit(Rectangle wanted, IReadOnlyList<Rectangle> areas)
    {
        Rectangle title = wanted with { Height = _titleHeight };
        Rectangle? reachable = areas.Select(area => (area, shown: Rectangle.Intersect(area, title)))
            .Where(a => a.shown.Width >= _reachableWidth && a.shown.Height >= _titleHeight)
            .OrderByDescending(a => a.shown.Width).Select(a => (Rectangle?)a.area).FirstOrDefault();
        Rectangle target = reachable ?? areas[0];
        var size = new Size(Math.Min(wanted.Width, target.Width), Math.Min(wanted.Height, target.Height));
        return reachable is not null ? new(wanted.Location, size) : Center(size, target);
    }

    internal static Rectangle Center(Size size, Rectangle area) =>
        new(area.X + (area.Width - size.Width) / 2, area.Y + (area.Height - size.Height) / 2, size.Width, size.Height);
}
