using System.Data;
using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;

internal static class ErpEndpoints
{
    public static void MapErpEndpoints(this WebApplication app)
    {
        var routes = app.MapGroup("/api/workspace/pipelines/{id:long}");
        routes.MapGet("/config", ReadConfig);
        routes.MapPost("/config", SaveConfig);
        routes.MapGet("/log", ReadLog);
        routes.MapPost("/runs", (long id, HttpContext http, OperatorStore store, CancellationToken cancel) =>
            CheckControl(id, false, http, store, cancel));
        routes.MapPost("/stop", (long id, HttpContext http, OperatorStore store, CancellationToken cancel) =>
            CheckControl(id, true, http, store, cancel));
    }

    private static IResult Problem(int status, string error) => Results.Json(new { error }, statusCode: status);

    private static SqlCommand Procedure(SqlConnection conn, string name, long id, byte[] token)
    {
        var command = new SqlCommand("airpc_workspace." + name, conn)
            { CommandType = CommandType.StoredProcedure, CommandTimeout = 20 };
        command.Parameters.Add("@TokenHash", SqlDbType.Binary, 32).Value = token;
        command.Parameters.Add("@PipelineId", SqlDbType.BigInt).Value = id;
        return command;
    }

    private static async Task<IResult> ReadConfig(long id, HttpContext http, OperatorStore store, CancellationToken cancel)
    {
        if (PortalSession.TokenHash(http) is not byte[] token) return Problem(401, "Sign in to continue.");
        await using var conn = await store.OpenConnection(cancel);
        using var command = Procedure(conn, "ErpReadConfig", id, token);
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, cancel);
        if (!await reader.ReadAsync(cancel)) return Problem(404, "The pipeline is unavailable.");
        var settings = JsonSerializer.Deserialize<JsonElement>(reader.GetString(0));
        var modules = JsonSerializer.Deserialize<JsonElement>(reader.GetString(1));
        var version = reader.IsDBNull(2) ? null : Convert.ToHexString(reader.GetFieldValue<byte[]>(2));
        return Results.Ok(new { settings, modules, version, runnerConnected = false });
    }

    private static async Task<IResult> SaveConfig(long id, HttpContext http, OperatorStore store, CancellationToken cancel)
    {
        if (PortalSession.TokenHash(http) is not byte[] token) return Problem(401, "Sign in to continue.");
        var identity = await store.ReadSession(token, cancel);
        if (identity is null) return Problem(401, "Sign in to continue.");
        if (identity.Role != "operator") return Problem(403, "Operator access is required.");
        var body = await http.Request.ReadFromJsonAsync<JsonElement>(cancel);
        ErpConfig config;
        try { config = ParseConfig(body); }
        catch (ArgumentException ex) { return Problem(400, ex.Message); }

        await using var conn = await store.OpenConnection(cancel);
        using var command = Procedure(conn, "ErpSaveConfig", id, token);
        command.Parameters.Add("@SettingsJson", SqlDbType.NVarChar, -1).Value = config.SettingsJson;
        command.Parameters.Add("@ModulesJson", SqlDbType.NVarChar, -1).Value = config.ModulesJson;
        command.Parameters.Add("@ExpectedVersion", SqlDbType.Binary, 8).Value = (object?)config.Version ?? DBNull.Value;
        var next = (byte[]?)await command.ExecuteScalarAsync(cancel) ??
            throw new InvalidOperationException("The database did not return an ERP settings revision.");
        return Results.Ok(new { version = Convert.ToHexString(next) });
    }

    private static async Task<IResult> ReadLog(long id, HttpContext http, OperatorStore store, CancellationToken cancel)
    {
        if (PortalSession.TokenHash(http) is not byte[] token) return Problem(401, "Sign in to continue.");
        var from = http.Request.Query["from"];
        long after = 0;
        if (from.Count != 0 && (from.Count != 1 || !long.TryParse(from[0], NumberStyles.None,
                CultureInfo.InvariantCulture, out after) || after > 9007199254740991L))
            return Problem(400, "Supply a non-negative log cursor.");
        await using var conn = await store.OpenConnection(cancel);
        using var command = Procedure(conn, "ErpReadLog", id, token);
        command.Parameters.Add("@After", SqlDbType.BigInt).Value = after;
        await using var reader = await command.ExecuteReaderAsync(cancel);
        var lines = new List<string>(); long next = after; bool more = false;
        while (await reader.ReadAsync(cancel))
        {
            if (lines.Count == 100) { more = true; break; }
            next = reader.GetInt64(0);
            lines.Add(reader.GetString(1));
        }
        if (!await reader.NextResultAsync(cancel) || !await reader.ReadAsync(cancel))
            throw new InvalidOperationException("The database did not return ERP run status.");
        return Results.Ok(new { lines, next, running = reader.GetBoolean(0), runnerConnected = false, hasMore = more });
    }

    private static async Task<IResult> CheckControl(long id, bool stop, HttpContext http, OperatorStore store, CancellationToken cancel)
    {
        if (PortalSession.TokenHash(http) is not byte[] token) return Problem(401, "Sign in to continue.");
        await using var conn = await store.OpenConnection(cancel);
        using var command = Procedure(conn, "ErpAuthorizeControl", id, token);
        command.Parameters.Add("@IsStop", SqlDbType.Bit).Value = stop;
        await command.ExecuteNonQueryAsync(cancel);
        // An authenticated runner and an idempotent execution protocol are required before dispatch.
        return Problem(503, "The Windows ERP runner is not connected.");
    }

    private sealed record ErpConfig(string SettingsJson, string ModulesJson, byte[]? Version);
    private static readonly HashSet<string> ReservedModuleNames = new(StringComparer.OrdinalIgnoreCase)
        { "ALL", "__proto__", "constructor", "prototype" };

    private static ErpConfig ParseConfig(JsonElement body)
    {
        if (body.ValueKind != JsonValueKind.Object) throw new ArgumentException("Send a configuration object.");
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var field in body.EnumerateObject())
            if (field.Name is not ("settings" or "modules" or "version") || !keys.Add(field.Name))
                throw new ArgumentException("Unrecognized or repeated configuration field.");
        if (!body.TryGetProperty("settings", out var settings) || settings.ValueKind != JsonValueKind.Object ||
            !body.TryGetProperty("modules", out var catalog) || catalog.ValueKind != JsonValueKind.Object ||
            !body.TryGetProperty("version", out var revision))
            throw new ArgumentException("Send settings, modules, and the version returned when you loaded this pipeline.");
        byte[]? version = null;
        if (revision.ValueKind != JsonValueKind.Null)
        {
            var hex = StringValue(revision, 16);
            if (!Regex.IsMatch(hex, @"\A[0-9A-Fa-f]{16}\z")) throw new ArgumentException("Invalid settings version.");
            version = Convert.FromHexString(hex);
        }
        var modules = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in catalog.EnumerateObject())
        {
            var kind = StringValue(entry.Value, 64);
            if (modules.Count >= 1500 || ReservedModuleNames.Contains(entry.Name) ||
                !Regex.IsMatch(entry.Name, @"\A[A-Za-z0-9_][A-Za-z0-9_.$-]{0,127}\z") ||
                !Regex.IsMatch(kind, @"\A[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\z") ||
                !modules.TryAdd(entry.Name, kind)) throw new ArgumentException("Check table names and types. A catalog may contain up to 1500 distinct tables.");
        }
        var values = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (var f in settings.EnumerateObject())
        {
            if (!values.TryAdd(f.Name, null)) throw new ArgumentException("Repeated ERP setting.");
            values[f.Name] = f.Name switch
            {
                "mode" => f.Value.ValueKind == JsonValueKind.String && f.Value.GetString() is "check" or "sync"
                    ? f.Value.GetString() : throw new ArgumentException("Mode must be check or sync."),
                "modules" => Selection(f.Value, modules),
                "full_refresh" => f.Value.ValueKind is JsonValueKind.True or JsonValueKind.False
                    ? f.Value.GetBoolean() : throw new ArgumentException("Full refresh must be true or false."),
                "date_from" or "date_to" => DateValue(f.Value, true),
                "history_start" => DateValue(f.Value, false),
                "max_workers" => Number(f.Value, 1, 26, true, f.Name),
                "chunk_size" => Number(f.Value, 1, int.MaxValue, true, f.Name),
                "recheck_days" => Number(f.Value, 0, int.MaxValue, true, f.Name),
                "pause_seconds" or "limit_wait_minutes" => Number(f.Value, 0, int.MaxValue, false, f.Name),
                "delete_guard_pct" => Number(f.Value, 0, 100, false, f.Name),
                "storage_account" => OptionalText(f.Value, 24, @"\A[a-z0-9]{3,24}\z", "storage account"),
                "container" => OptionalText(f.Value, 63, @"\A(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\z", "container"),
                "base_path" => Folder(f.Value),
                "api_host" => Host(f.Value),
                "keychain_service" => OptionalText(f.Value, 160, @"\A[\p{L}\p{N}][\p{L}\p{N} ._-]*\z", "keychain service identifier"),
                "api_region" or "api_service" => OptionalText(f.Value, 128, @"\A[A-Za-z0-9][A-Za-z0-9._-]*\z", "API region or service identifier"),
                _ => throw new ArgumentException("Unrecognized ERP setting.")
            };
        }
        if (values.GetValueOrDefault("date_from") is string a && values.GetValueOrDefault("date_to") is string b &&
            ParseDate(a, out var start) && ParseDate(b, out var end) && end < start)
            throw new ArgumentException("The end date must be on or after the start date.");
        return new ErpConfig(JsonSerializer.Serialize(values), JsonSerializer.Serialize(modules), version);
    }

    private static string Selection(JsonElement value, Dictionary<string,string> catalog)
    {
        var text = StringValue(value, 200000);
        if (text.Length == 0) return "";
        if (text == "ALL" && catalog.Count > 0) return "ALL";
        var selected = text.Split(',', StringSplitOptions.TrimEntries);
        var names = new HashSet<string>(catalog.Keys, StringComparer.OrdinalIgnoreCase);
        var unique = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < selected.Length; i++)
        {
            if (!names.TryGetValue(selected[i], out var canonical) || !unique.Add(canonical))
                throw new ArgumentException("Selected tables must exist in this catalog and appear only once.");
            selected[i] = canonical;
        }
        return string.Join(",", selected);
    }

    private static string StringValue(JsonElement v, int max)
    {
        if (v.ValueKind != JsonValueKind.String || v.GetString() is not string s || s.Length > max || s.Any(char.IsControl))
            throw new ArgumentException("An ERP text field has an invalid type, length or control character.");
        return s.Trim();
    }
    private static string OptionalText(JsonElement v, int max, string pattern, string name)
    {
        var text = StringValue(v, max);
        if (text.Length != 0 && !Regex.IsMatch(text, pattern)) throw new ArgumentException("Invalid " + name + ".");
        return text;
    }
    private static bool ParseDate(string date, out DateOnly value) =>
        DateOnly.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out value);
    private static string DateValue(JsonElement v, bool allowYesterday)
    {
        var s = StringValue(v, 10);
        if (s.Length == 0 || (allowYesterday && s == "yesterday") || ParseDate(s, out _)) return s;
        throw new ArgumentException(allowYesterday ? "Use YYYY-MM-DD, yesterday, or a blank date." : "Use YYYY-MM-DD or a blank history start.");
    }
    private static object? Number(JsonElement v, decimal min, decimal max, bool integer, string name)
    {
        if (v.ValueKind == JsonValueKind.Null || (v.ValueKind == JsonValueKind.String && v.GetString() == "")) return null;
        if (v.ValueKind != JsonValueKind.Number || !v.TryGetDecimal(out var n) || n < min || n > max ||
            (integer && n != decimal.Truncate(n))) throw new ArgumentException("Invalid value for " + name + ".");
        return n;
    }
    private static string Folder(JsonElement v)
    {
        var s = StringValue(v, 512);
        if (s.Length == 0) return s;
        if (s.Split('/').Any(part => part is "" or "." or ".." || !Regex.IsMatch(part, @"\A[\p{L}\p{N}_. -]+\z")))
            throw new ArgumentException("Use a relative folder path with ordinary folder names.");
        return s;
    }
    private static string Host(JsonElement v)
    {
        var s = StringValue(v, 2048);
        if (s.Length == 0) return s;
        if (s.IndexOfAny(new[]{'@','?','#','\\','%'}) >= 0 || s.Any(char.IsWhiteSpace))
            throw new ArgumentException("Use an API hostname or HTTPS address without credentials, a query or a fragment.");
        var address = s.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ? s : "https://" + s;
        if ((!s.StartsWith("https://", StringComparison.OrdinalIgnoreCase) && s.Contains("://", StringComparison.Ordinal)) ||
            !Uri.TryCreate(address, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps ||
            uri.HostNameType is not (UriHostNameType.Dns or UriHostNameType.IPv4 or UriHostNameType.IPv6) ||
            uri.UserInfo.Length != 0 || !Regex.IsMatch(uri.AbsolutePath, @"\A/[A-Za-z0-9_./~-]*\z"))
            throw new ArgumentException("Use an API hostname or an HTTPS base address.");
        return s;
    }
}
