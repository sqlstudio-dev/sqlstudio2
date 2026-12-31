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

using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace EndlessControl.Windows;

// Compiled only into the isolated desktop test build. Commands arrive from the parent test process.
internal sealed partial class MainForm
{
    async partial void StartPageTests(Exception? startupError)
    {
        if (!Console.IsInputRedirected || !Console.IsOutputRedirected) return;
        try
        {
            using var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            using var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
            if (startupError is not null)
            {
                output.WriteLine(JsonSerializer.Serialize(new { error = $"WebView2 startup: {startupError.Message}" }));
                return;
            }
            while (await Task.Run(input.ReadLine) is { } parameters)
            {
                var core = _webView.CoreWebView2;
                if (core is null) return;
                try
                {
                    var reply = IsTrusted(core.Source)
                        ? await core.CallDevToolsProtocolMethodAsync("Runtime.evaluate", parameters)
                        : "{}";
                    await output.WriteLineAsync(JsonNode.Parse(reply)!.ToJsonString());
                }
                catch (System.Runtime.InteropServices.COMException ex)
                {
                    output.WriteLine(JsonSerializer.Serialize(new { error = $"WebView2 evaluation: {ex.Message}" }));
                    return;
                }
            }
        }
        catch (IOException) { /* The test process closed its pipes. */ }
    }
}
