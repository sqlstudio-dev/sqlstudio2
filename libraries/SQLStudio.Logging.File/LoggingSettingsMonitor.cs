using System.Diagnostics;
using System.Text.Json;

namespace SQLStudio.Logging.Storage;

public sealed class LoggingSettingsMonitor : IDisposable
{
    private readonly Lock _gate = new();
    private readonly string _directory;
    private readonly LoggingService _logging;
    private readonly LogFiles _files;
    private readonly System.Threading.Timer _timer;
    private DateTime? _modified;

    public LoggingSettingsMonitor(string directory, LoggingService logging, LogFiles files)
    {
        _directory = directory;
        _logging = logging;
        _files = files;
        _timer = new System.Threading.Timer(_ => Refresh(), null, 0, 1000);
    }

    private void Refresh()
    {
        lock (_gate)
        {
            try
            {
                DateTime modified = File.GetLastWriteTimeUtc(Path.Combine(_directory, "logging.json"));
                if (modified == _modified)
                    return;

                Apply(LoggingOptions.Read(_directory));
                _modified = modified;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
            {
                Trace.TraceWarning("Cannot reload logging settings.");
            }
        }
    }

    private void Apply(LoggingOptions settings)
    {
        _files.Apply(settings);
        _logging.Apply(settings);
    }

    public void Save(LoggingOptions settings)
    {
        lock (_gate)
        {
            if (settings.Enabled && settings.FileEnabled)
                Directory.CreateDirectory(_files.ResolveFolder(settings));

            settings.Save(_directory);
            Apply(settings);
            _modified = null;
        }
    }

    public void Dispose() => _timer.DisposeAsync().AsTask().GetAwaiter().GetResult();
}
