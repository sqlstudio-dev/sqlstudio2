using System.Diagnostics;
using System.Text.Json;
using SQLStudio.Logging;
using SQLStudio.Logging.Storage;

namespace EndlessControl.Windows;

internal sealed partial class MainForm
{
    private const string _diagnosticChannel = "endless.diagnostics:";
    private bool _diagnosticPending;

    private async Task HandleDiagnosticsAsync(string frame)
    {
        if (_diagnosticPending || frame.Length > 20000)
            return;

        _diagnosticPending = true;
        AssistantPipe document = _assistant;
        Guid id = Guid.Empty;
        string reply;
        try
        {
            using JsonDocument request = JsonDocument.Parse(frame);
            JsonElement root = request.RootElement;
            id = root.GetProperty("id").GetGuid();
            string? action = root.GetProperty("action").GetString();
            string? destination = null;
            if (action == "export")
            {
                using var picker = new SaveFileDialog
                {
                    Filter = "ZIP archive|*.zip",
                    FileName = "SQLStudio2-logs.zip"
                };
                if (picker.ShowDialog(this) == DialogResult.OK)
                    destination = picker.FileName;
            }

            reply = await Task.Run(() =>
            {
                switch (action)
                {
                    case "save":
                        _sync.Save(LoggingOptions.Parse(root.GetProperty("settings").GetRawText()));
                        break;
                    case "open":
                        string folder = _files.Folder;
                        Directory.CreateDirectory(folder);
                        Process.Start(new ProcessStartInfo(folder) { UseShellExecute = true })?.Dispose();
                        break;
                    case "export":
                        if (destination != null)
                            _files.Export(destination);

                        break;
                    case "clear":
                        string expected = root.GetProperty("folder").GetString() ?? throw new InvalidDataException();
                        _files.Cleanup(clear: true, expectedFolder: expected);
                        break;
                    case "read":
                        break;
                    default:
                        throw new InvalidDataException();
                }

                DateTimeOffset? Bound(string key) => root.TryGetProperty(key, out JsonElement value)
                    ? value.GetDateTimeOffset() : null;
                LogCursor? cursor = root.TryGetProperty("cursor", out JsonElement next)
                    ? new LogCursor(next.GetProperty("file").GetString() ?? "", next.GetProperty("offset").GetInt64())
                    : null;
                LogPage page = _files.ReadPage(Bound("from"), Bound("until"), cursor);
                return JsonSerializer.Serialize(new
                {
                    id,
                    settings = JsonSerializer.Deserialize<JsonElement>(_logging.Options.ToJson()),
                    defaults = JsonSerializer.Deserialize<JsonElement>(new LoggingOptions().ToJson()),
                    categories = Diagnostics.Categories,
                    folder = _files.Folder,
                    dropped = _logging.Dropped,
                    entries = page.Entries,
                    next = page.Next == null ? null : new
                    {
                        file = page.Next.File,
                        offset = page.Next.Offset
                    }
                });
            });
        }
        catch (Exception error)
        {
            Trace.TraceWarning("Diagnostics request failed: {0}", error.GetType().Name);
            reply = JsonSerializer.Serialize(new { id, error = "Diagnostics unavailable" });
        }
        finally
        {
            _diagnosticPending = false;
        }

        if (!IsDisposed && ReferenceEquals(document, _assistant) && IsTrusted(_webView.Source?.AbsoluteUri))
            _webView.CoreWebView2.PostWebMessageAsString(_diagnosticChannel + reply);
    }
}
