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

using System.Security.Cryptography;
using System.Text;

namespace EndlessControl.Windows;

/// <summary>
/// The per-user folders. APPDATA and LOCALAPPDATA are honoured when set, as the backend honours APPDATA
/// (backend/app/user_data.py), so host and backend always agree on the folder, including in tests.
/// </summary>
internal static class UserFolders
{
    /// <summary>%APPDATA%\SQLStudio2: workspace.json, config.json and the backend's per-user data.</summary>
    internal static string Roaming => Path.Combine(Resolve("APPDATA", Environment.SpecialFolder.ApplicationData), "SQLStudio2");

    /// <summary>%APPDATA%\EndlessControl, the per-user folder of earlier builds. Read, never written: the backend copies
    /// its state over once (backend/app/user_data.py), and workspace.json is read from it until the new one exists.</summary>
    internal static string PreviousRoaming => Path.Combine(Resolve("APPDATA", Environment.SpecialFolder.ApplicationData), "EndlessControl");

    /// <summary>%LOCALAPPDATA%\SQLStudio2: the WebView2 profile (page storage and caches). Never the install folder,
    /// which is read-only under Program Files.</summary>
    internal static string Local => Path.Combine(Resolve("LOCALAPPDATA", Environment.SpecialFolder.LocalApplicationData), "SQLStudio2");

    /// <summary>%LOCALAPPDATA%\EndlessControl, where earlier builds kept the WebView2 profile. Read, never written: the
    /// profile is copied over once (<see cref="WebViewProfile"/>).</summary>
    internal static string PreviousLocal => Path.Combine(Resolve("LOCALAPPDATA", Environment.SpecialFolder.LocalApplicationData), "EndlessControl");

    /// <summary>One running app per per-user data folder: the name of its single-instance claim.</summary>
    internal static string InstanceName(string roaming) =>
        @"Local\com.endlesscontrol.desktop." +
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Path.GetFullPath(roaming).ToUpperInvariant())))[..32];

    private static string Resolve(string variable, Environment.SpecialFolder folder) =>
        Environment.GetEnvironmentVariable(variable) is { Length: > 0 } value && Path.IsPathFullyQualified(value)
            ? value : Environment.GetFolderPath(folder);
}
