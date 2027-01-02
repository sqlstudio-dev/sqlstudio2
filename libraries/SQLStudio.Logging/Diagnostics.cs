using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Logging;

namespace SQLStudio.Logging;

internal sealed record EventDefinition(int Id, string Source, string Category, LogLevel Level, string Message);

public static class Diagnostics
{
    internal static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        Converters = { new JsonStringEnumConverter<LogLevel>(allowIntegerValues: false) },
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        MaxDepth = 8
    };

    private static readonly Dictionary<string, EventDefinition> _events = LoadEvents();

    private static Dictionary<string, EventDefinition> LoadEvents()
    {
        using Stream stream = typeof(Diagnostics).Assembly.GetManifestResourceStream("diagnostics.json")!;
        return JsonSerializer.Deserialize<Dictionary<string, EventDefinition>>(stream, Json)!;
    }

    public static IEnumerable<string> Categories => _events.Values
        .SelectMany(item => new[] { item.Category.Split('.')[0], item.Category }).Distinct().Order();

    public static void Record(this ILogger logger, string eventName, Guid? operationId = null,
        long? durationMs = null, Exception? exception = null)
    {
        EventDefinition definition = _events[eventName];
        // Never hand the original exception, request, SQL or connection object to a sink.
        logger.Log(definition.Level, new EventId(definition.Id, eventName),
            "{Description} {EventName} {Source} {Category} {OperationId} {DurationMs} {ExceptionType}",
            definition.Message, eventName, definition.Source, definition.Category, operationId, durationMs, exception?.GetType().Name);
    }

    private sealed record IncomingEvent(string EventName, Guid OperationId, long? DurationMs);

    public static bool Receive(ILogger logger, string source, string frame)
    {
        if (frame.Length > 512 || source is not ("Web" or "Python"))
            return false;

        try
        {
            IncomingEvent? data = JsonSerializer.Deserialize<IncomingEvent>(frame, Json);
            if (data?.EventName is null || data.OperationId == Guid.Empty || data.DurationMs is < 0 or > 86400000 ||
                !_events.TryGetValue(data.EventName, out EventDefinition? definition) || definition.Source != source)
            {
                return false;
            }

            logger.Record(data.EventName, data.OperationId, data.DurationMs);
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }
}
