using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Serilog;
using Serilog.Configuration;
using Serilog.Events;
using Serilog.Formatting;
using Serilog.Sinks.File;

namespace SQLStudio.Logging.Storage;

public sealed record LogCursor(string File, long Offset);
public sealed record LogPage(JsonElement[] Entries, LogCursor? Next);

public sealed partial class LogFiles(string directory, LoggingOptions options) : FileLifecycleHooks, ITextFormatter, Serilog.Core.ILogEventSink, IDisposable
{
    private readonly Lock _gate = new();
    private volatile LoggingOptions _settings = options;
    private Serilog.Core.Logger? _writer;
    private DateOnly _day;

    public string Folder => ResolveFolder(_settings);

    internal string ResolveFolder(LoggingOptions settings)
    {
        string root = Path.Combine(directory, "Logs");
        string folder = Path.Combine(root, settings.Subfolder);
        if (new DirectoryInfo(root).LinkTarget != null || new DirectoryInfo(folder).LinkTarget != null)
            throw new IOException("Linked log folders are not supported.");

        return folder;
    }

    public void Configure(LoggerSinkConfiguration sinks) => sinks.Sink(this);

    public void Apply(LoggingOptions updated)
    {
        lock (_gate)
        {
            if (_settings.Subfolder != updated.Subfolder || _settings.MaxFileSizeMB != updated.MaxFileSizeMB ||
                _settings.RetentionDays != updated.RetentionDays || _settings.MaxDirectorySizeMB != updated.MaxDirectorySizeMB ||
                !updated.Enabled || !updated.FileEnabled)
            {
                Dispose();
            }

            _settings = updated;
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _writer?.Dispose();
            _writer = null;
        }
    }

    public void Emit(LogEvent logEvent)
    {
        lock (_gate)
        {
            if (!_settings.Enabled || !_settings.FileEnabled)
                return;

            DateTime now = DateTime.Now;
            DateOnly today = DateOnly.FromDateTime(now);
            if (_writer is null || today != _day)
            {
                Dispose();
                _day = today;
                string name = FormattableString.Invariant($"SQLStudio2-{now:yyyy-MM-dd-HHmmss}-Desktop-{Environment.ProcessId}.jsonl");
                _writer = new LoggerConfiguration().MinimumLevel.Verbose()
                    .WriteTo.File(this, Path.Combine(Folder, name), rollOnFileSizeLimit: true,
                        fileSizeLimitBytes: _settings.MaxFileSizeMB * 1024L * 1024, retainedFileCountLimit: null,
                        encoding: new UTF8Encoding(false), hooks: this).CreateLogger();
            }

            _writer.Write(logEvent);
        }
    }

    [GeneratedRegex(@"^SQLStudio2-(?:[a-f0-9]{32}-[0-9]{8}|[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}-(?:Desktop|Backend)-[0-9]+)(?:_[0-9]+)?\.jsonl$")]
    private static partial Regex FilePattern();

    public IEnumerable<FileInfo> Files() => Enumerate(Folder);

    private static IEnumerable<FileInfo> Enumerate(string folder)
    {
        if (!Directory.Exists(folder))
            return [];

        return new DirectoryInfo(folder).EnumerateFiles("SQLStudio2-*.jsonl")
            .Where(file => FilePattern().IsMatch(file.Name) && !file.Attributes.HasFlag(FileAttributes.ReparsePoint))
            .OrderByDescending(file => file.LastWriteTimeUtc);
    }

    public JsonElement[] RecentEvents() => ReadPage().Entries;

    public LogPage ReadPage(DateTimeOffset? from = null, DateTimeOffset? until = null, LogCursor? cursor = null)
    {
        if (from >= until || cursor?.Offset < 0)
            throw new InvalidDataException("Invalid time range or offset.");

        var entries = new List<(DateTimeOffset Time, JsonElement Data)>();
        LogPage Page(LogCursor? next) => new(
            entries.OrderByDescending(item => item.Time).Select(item => item.Data).ToArray(), next);

        foreach (FileInfo file in Files())
        {
            if (cursor != null && cursor.File != file.Name)
                continue;

            using FileStream stream = file.Open(FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            // Directory metadata can lag behind an active writer on Windows.
            long length = stream.Length;
            long offset = cursor == null ? length : Math.Min(cursor.Offset, length);
            cursor = null;
            foreach ((long end, string line) in ReverseLines(stream, offset))
            {
                try
                {
                    using JsonDocument document = JsonDocument.Parse(line);
                    JsonElement root = document.RootElement;
                    if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("timestamp", out JsonElement date) ||
                        date.ValueKind != JsonValueKind.String || !date.TryGetDateTimeOffset(out DateTimeOffset time) ||
                        time < from || time >= until)
                    {
                        continue;
                    }

                    if (entries.Count == 1000)
                        return Page(new LogCursor(file.Name, end));

                    entries.Add((time, root.Clone()));
                }
                catch (JsonException)
                {
                    // Ignore incomplete or malformed records without losing the rest of the file.
                }
            }
        }

        return Page(null);
    }

    // Read backwards in bounded blocks. The cursor is the byte just after the next unread row.
    private static IEnumerable<(long End, string Line)> ReverseLines(FileStream stream, long end)
    {
        byte[] buffer = new byte[65536];
        long blockEnd = end;
        long position = end;
        long lineEnd = end;
        while (position > 0)
        {
            blockEnd = position;
            int length = (int)Math.Min(position, buffer.Length);
            position -= length;
            stream.Position = position;
            stream.ReadExactly(buffer, 0, length);
            for (int index = length - 1; index >= 0; index--)
            {
                if (buffer[index] != '\n')
                    continue;

                long start = position + index + 1;
                if (lineEnd - start is > 0 and <= 4096)
                    yield return (lineEnd, ReadLine(start, lineEnd));

                lineEnd = start - 1;
            }
        }

        if (lineEnd is > 0 and <= 4096)
            yield return (lineEnd, ReadLine(0, lineEnd));

        string ReadLine(long start, long stop)
        {
            int size = (int)(stop - start);
            if (stop <= blockEnd)
                return Encoding.UTF8.GetString(buffer, (int)(start - position), size);

            byte[] split = new byte[size];
            stream.Position = start;
            stream.ReadExactly(split);
            return Encoding.UTF8.GetString(split);
        }
    }

    public override Stream OnFileOpened(string path, Stream underlyingStream, Encoding encoding)
    {
        try
        {
            Cleanup();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            Trace.TraceWarning("Log retention failed.");
        }

        return underlyingStream;
    }

    public void Cleanup(bool clear = false, string? expectedFolder = null)
    {
        LoggingOptions options = _settings;
        string folder = ResolveFolder(options);
        if (expectedFolder != null && expectedFolder != folder)
            throw new InvalidDataException("Log folder changed.");
        DateTime cutoff = DateTime.UtcNow.AddDays(-options.RetentionDays);
        long remaining = (options.MaxDirectorySizeMB - options.MaxFileSizeMB) * 1024L * 1024;
        foreach (FileInfo file in Enumerate(folder))
        {
            try
            {
                remaining -= file.Length;
                if (!clear && remaining >= 0 && file.LastWriteTimeUtc >= cutoff)
                    continue;

                // Only closed files. Active writers do not share delete access on Windows.
                using FileStream exclusive = file.Open(FileMode.Open, FileAccess.Read, FileShare.Delete);
                file.Delete();
            }
            catch (IOException)
            {
                // In use by another writer or already removed by a concurrent cleanup.
            }
        }
    }

    public void Export(string destination)
    {
        string temporary = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(destination))!, Path.GetRandomFileName());
        try
        {
            using (ZipArchive archive = ZipFile.Open(temporary, ZipArchiveMode.Create))
            {
                foreach (FileInfo file in Files())
                {
                    using FileStream input = file.Open(FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
                    using Stream output = archive.CreateEntry(file.Name).Open();
                    input.CopyTo(output);
                }
            }
            File.Move(temporary, destination, overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }
    }

    public void Format(LogEvent entry, TextWriter output)
    {
        object? Value(string key) => (entry.Properties.GetValueOrDefault(key) as ScalarValue)?.Value;
        object? id = entry.Properties.GetValueOrDefault("EventId") is StructureValue eventId
            ? (eventId.Properties.FirstOrDefault(property => property.Name == "Id")?.Value as ScalarValue)?.Value
            : Value("EventId");
        output.WriteLine(JsonSerializer.Serialize(new
        {
            timestamp = entry.Timestamp.UtcDateTime,
            level = ((LogLevel)entry.Level).ToString(),
            source = Value("Source") ?? "Windows",
            category = Value("Category") ?? Value("SourceContext"),
            eventId = id,
            eventName = Value("EventName") ?? "Diagnostic",
            message = Value("Description") ?? entry.MessageTemplate.Text,
            applicationVersion = Value("ApplicationVersion"),
            instanceId = Value("InstanceId"),
            operationId = Value("OperationId"),
            durationMs = Value("DurationMs"),
            exceptionType = Value("ExceptionType") ?? entry.Exception?.GetType().Name
        }));
    }
}
