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

public sealed partial class LogFiles(string directory, LoggingOptions options) : FileLifecycleHooks, ITextFormatter
{
    public string Folder { get; } = Path.Combine(directory, "Logs");

    public void Configure(LoggerSinkConfiguration sinks)
    {
        string path = Path.Combine(Folder, $"SQLStudio2-{Guid.NewGuid():N}-.jsonl");
        sinks.File(this, path, rollingInterval: RollingInterval.Day, rollOnFileSizeLimit: true,
            fileSizeLimitBytes: options.MaxFileSizeMB * 1024L * 1024, retainedFileCountLimit: null,
            encoding: new UTF8Encoding(false), hooks: this);
    }

    [GeneratedRegex(@"^SQLStudio2-[a-f0-9]{32}-[0-9]{8}(?:_[0-9]+)?\.jsonl$")]
    private static partial Regex FilePattern();

    public IEnumerable<FileInfo> Files()
    {
        if (!Directory.Exists(Folder))
            return [];

        return new DirectoryInfo(Folder).EnumerateFiles("SQLStudio2-*.jsonl")
            .Where(file => FilePattern().IsMatch(file.Name) && !file.Attributes.HasFlag(FileAttributes.ReparsePoint))
            .OrderByDescending(file => file.LastWriteTimeUtc);
    }

    public string RecentEntries()
    {
        var entries = new List<(DateTimeOffset Time, string Text)>();
        foreach (FileInfo file in Files().Take(5))
        {
            using FileStream stream = file.Open(FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            stream.Position = Math.Max(0, stream.Length - 65536);
            using var reader = new StreamReader(stream);
            if (stream.Position > 0)
                reader.ReadLine();

            while (reader.ReadLine() is string line)
            {
                try
                {
                    using JsonDocument document = JsonDocument.Parse(line);
                    JsonElement root = document.RootElement;
                    if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("timestamp", out JsonElement date) ||
                        date.ValueKind != JsonValueKind.String || !date.TryGetDateTimeOffset(out DateTimeOffset time))
                    {
                        continue;
                    }

                    string Field(string key) => root.TryGetProperty(key, out JsonElement value) ? value.ToString() : "";
                    string duration = Field("durationMs");
                    string details = duration.Length > 0 ? $" ({duration} ms)" : "";
                    entries.Add((time, $"{time.LocalDateTime:yyyy-MM-dd HH:mm:ss.fff}   {Field("level")}   " +
                        $"{Field("source")} · {Field("category")}   {Field("message")}{details}   " +
                        $"{Field("exceptionType")}   {Field("operationId")}"));
                }
                catch (JsonException)
                {
                    // A concurrent write or an interrupted process may leave a partial line.
                }
            }
        }

        return string.Join(Environment.NewLine, entries.OrderByDescending(item => item.Time).Select(item => item.Text));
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

    public void Cleanup(bool clear = false)
    {
        DateTime cutoff = DateTime.UtcNow.AddDays(-options.RetentionDays);
        long remaining = (options.MaxDirectorySizeMB - options.MaxFileSizeMB) * 1024L * 1024;
        foreach (FileInfo file in Files())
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
