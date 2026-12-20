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


using System.Diagnostics;

namespace EndlessControl.Windows;

/// <summary>
/// The WebView2 profile, which holds the page's storage (editor tabs, workspace state). Earlier builds kept it in
/// %LOCALAPPDATA%\EndlessControl\WebView2. On the first start after the rename it is copied into the new folder once,
/// as the backend copies its state (backend/app/user_data.py): the earlier profile is never changed.
/// </summary>
internal static class WebViewProfile
{
    /// <summary>Browser caches, rebuilt on demand: not worth copying.</summary>
    private static readonly HashSet<string> Caches = new(StringComparer.OrdinalIgnoreCase)
    {
        "Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache",
    };

    /// <summary>
    /// The profile folder to use. When <paramref name="current"/> does not exist and <paramref name="previous"/> does, the
    /// earlier profile, without caches, is copied into a staging folder and renamed into place, so a crash never leaves
    /// half a profile. If the copy fails (an earlier build still holds its files), the earlier profile is used in place
    /// for this launch, so no page storage is lost, and the copy is tried again on the next start.
    /// </summary>
    internal static string Prepare(string current, string previous)
    {
        if (Directory.Exists(current) || !Directory.Exists(previous)) return current;
        var staging = current + ".migrating";
        try
        {
            if (Directory.Exists(staging)) Directory.Delete(staging, recursive: true);
            CopyWithoutCaches(previous, staging);
            Directory.Move(staging, current);
            return current;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Trace.TraceWarning($"The WebView2 profile of earlier builds could not be copied; using it in place: {ex.Message}");
            try
            {
                if (Directory.Exists(staging)) Directory.Delete(staging, recursive: true);
            }
            catch (Exception cleanup) when (cleanup is IOException or UnauthorizedAccessException)
            {
                Trace.TraceWarning($"{staging} could not be removed; it is replaced on the next start: {cleanup.Message}");
            }
            return previous;
        }
    }

    private static void CopyWithoutCaches(string source, string destination)
    {
        Directory.CreateDirectory(destination);
        foreach (var file in Directory.EnumerateFiles(source))
            File.Copy(file, Path.Combine(destination, Path.GetFileName(file)));
        foreach (var folder in Directory.EnumerateDirectories(source))
        {
            var name = Path.GetFileName(folder);
            if (!Caches.Contains(name)) CopyWithoutCaches(folder, Path.Combine(destination, name));
        }
    }
}
