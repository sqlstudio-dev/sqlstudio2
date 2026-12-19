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

using System.Runtime.InteropServices;

namespace EndlessControl.Windows;

/// <summary>
/// One app per per-user data folder in a session (<see cref="UserFolders.InstanceName"/>). A second launch asks the
/// running one to come to the front and exits, so it never starts a second backend on the same per-user data (the
/// backend refuses that too).
/// </summary>
internal sealed class SingleInstance : IDisposable
{
    private const int AnyProcess = -1;
    private readonly EventWaitHandle _activate;
    private RegisteredWaitHandle? _wait;

    private SingleInstance(EventWaitHandle activate) => _activate = activate;

    /// <summary>The claim for this process, or null after signalling the instance that already runs.</summary>
    internal static SingleInstance? TryClaim(string name)
    {
        var activate = new EventWaitHandle(false, EventResetMode.AutoReset, name, out var created);
        if (created) return new SingleInstance(activate);
        // The running instance may take the foreground: this launch has it, being the one the user just started.
        _ = AllowSetForegroundWindow(AnyProcess);
        activate.Set();
        activate.Dispose();
        return null;
    }

    /// <summary>Calls <paramref name="activated"/> on a thread-pool thread whenever another launch is refused.</summary>
    internal void OnActivated(Action activated) =>
        _wait = ThreadPool.RegisterWaitForSingleObject(_activate, (_, _) => activated(), null, Timeout.Infinite, executeOnlyOnce: false);

    public void Dispose()
    {
        _wait?.Unregister(null);
        _activate.Dispose();
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AllowSetForegroundWindow(int processId);
}
