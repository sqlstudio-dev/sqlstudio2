using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace SQLStudio.Logging;

public sealed record LoggingOptions
{
    public bool Enabled { get; init; } = true;
#if DEBUG
    public LogLevel MinimumLevel { get; init; } = LogLevel.Debug;
#else
    public LogLevel MinimumLevel { get; init; } = LogLevel.Information;
#endif
    public Dictionary<string, LogLevel> Categories { get; init; } = [];
    public int MaxFileSizeMB { get; init; } = 20;
    public int RetentionDays { get; init; } = 14;
    public int MaxDirectorySizeMB { get; init; } = 500;

    public bool Allows(string category, LogLevel level)
    {
        while (Enabled)
        {
            if (Categories.TryGetValue(category, out LogLevel minimum))
                return level >= minimum;

            int separator = category.LastIndexOf('.');
            if (separator < 0)
                return level >= MinimumLevel;

            category = category[..separator];
        }

        return false;
    }

    private void Validate()
    {
        if (Categories is null || Categories.Count > 100 || MaxFileSizeMB is < 1 or > 1024 ||
            RetentionDays is < 1 or > 3650 || MaxDirectorySizeMB < MaxFileSizeMB || MaxDirectorySizeMB > 102400)
        {
            throw new InvalidDataException("Invalid logging settings.");
        }
    }

    public static LoggingOptions Read(string directory)
    {
        string path = Path.Combine(directory, "logging.json");
        if (!File.Exists(path))
            return new();

        if (new FileInfo(path).Length > 16384)
            throw new InvalidDataException("Logging settings are too large.");

        LoggingOptions settings = JsonSerializer.Deserialize<LoggingOptions>(File.ReadAllText(path), Diagnostics.Json)
            ?? throw new InvalidDataException("Missing logging settings.");
        settings.Validate();
        return settings;
    }

    public void Save(string directory)
    {
        Validate();
        Directory.CreateDirectory(directory);
        string temporary = Path.Combine(directory, Path.GetRandomFileName());
        try
        {
            File.WriteAllText(temporary, JsonSerializer.Serialize(this, Diagnostics.Json));
            File.Move(temporary, Path.Combine(directory, "logging.json"), overwrite: true);
        }
        finally
        {
            File.Delete(temporary);
        }
    }
}
