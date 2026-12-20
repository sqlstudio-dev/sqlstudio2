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
using System.Text.Json;
using System.Text.Json.Nodes;

namespace EndlessControl.Windows;

/// <summary>
/// workspace.json: the host's own state, such as the main window's place. A missing or damaged file reads as empty;
/// writing replaces one section and keeps the others, through a temporary file so a crash never leaves half a file.
/// Until the file exists, the one of earlier builds (<paramref name="previousPath"/>) is read instead; it is never written.
/// </summary>
internal sealed class WorkspaceStore(string path, string? previousPath = null)
{
    private const long MaxFileSize = 1024 * 1024;

    internal string FilePath { get; } = path;

    internal static WorkspaceStore ForCurrentUser() => new(Path.Combine(UserFolders.Roaming, "workspace.json"),
                                                           Path.Combine(UserFolders.PreviousRoaming, "workspace.json"));

    internal JsonObject Load()
    {
        try
        {
            var file = new FileInfo(FilePath);
            if (!file.Exists && previousPath is not null) file = new FileInfo(previousPath);
            if (!file.Exists || file.Length > MaxFileSize) return [];
            return JsonNode.Parse(File.ReadAllText(file.FullName)) as JsonObject ?? [];
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            Trace.TraceWarning($"workspace.json could not be read: {ex.Message}");
            return [];
        }
    }

    /// <summary>Replaces one section; false when the file could not be written.</summary>
    internal bool Save(string section, JsonNode value)
    {
        var workspace = Load();
        workspace[section] = value.DeepClone();
        var temporary = FilePath + ".tmp";
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!);
            File.WriteAllText(temporary, workspace.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
            File.Move(temporary, FilePath, overwrite: true);
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Trace.TraceWarning($"workspace.json could not be written: {ex.Message}");
            try { File.Delete(temporary); }
            catch (Exception cleanup) when (cleanup is IOException or UnauthorizedAccessException) { }
            return false;
        }
    }
}
