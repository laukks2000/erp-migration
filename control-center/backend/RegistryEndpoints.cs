using System.Data;
using System.Globalization;
using System.Text.Json;
using Microsoft.Data.SqlClient;

internal static class RegistryEndpoints
{
    public static void MapRegistryEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/api/workspace");
        group.MapGet("", ReadWorkspace);

        MapWrite(group, "/customers", "CreateCustomer", (command, data) =>
        {
            var key = RequiredText(data, "key", 64).ToLowerInvariant();
            if (!char.IsAsciiLetterOrDigit(key[0]) ||
                key.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_')))
                throw new InputError("Enter a customer key using letters, digits, hyphens and underscores.");
            Text(command, "@CustomerKey", key, 64, SqlDbType.VarChar);
            Name(command, data);
        }, returnsId: true);
        MapWrite(group, "/customers/{id}/edit", "UpdateCustomer", Name, "@CustomerId");

        MapWrite(group, "/staff", "CreateStaff", (command, data) =>
        {
            CustomerId(command, data);
            Text(command, "@DisplayName", RequiredText(data, "displayName", 160), 160);
            var username = Operators.NormalizeUsername(RequiredText(data, "username", 128));
            if (username is null) throw new InputError("Enter a valid staff username.");
            Text(command, "@Username", username, 128);
            PasswordHash(command, data, username);
        }, returnsId: true, precheckOperator: true);
        MapWrite(group, "/staff/{id}/status", "SetStaffEnabled",
            (command, data) => Flag(command, "@Enabled", data, "enabled"), "@StaffMemberId");
        MapWrite(group, "/staff/{id}/password", "ResetStaffPassword",
            (command, data) => PasswordHash(command, data, string.Empty), "@StaffMemberId", precheckOperator: true);

        MapWrite(group, "/connections", "CreateConnection", (command, data) =>
        {
            CustomerId(command, data);
            ConnectionFields(command, data);
        }, returnsId: true);
        MapWrite(group, "/connections/{id}/edit", "UpdateConnection", ConnectionFields, "@ConnectionId");
        MapWrite(group, "/connections/{id}/status", "SetConnectionEnabled",
            (command, data) => Flag(command, "@Enabled", data, "enabled"), "@ConnectionId");

        MapWrite(group, "/pipelines", "CreatePipeline", (command, data) =>
        {
            CustomerId(command, data);
            PipelineFields(command, data);
        }, returnsId: true);
        MapWrite(group, "/pipelines/{id}/edit", "UpdatePipeline", (command, data) =>
        {
            PipelineFields(command, data);
            command.Parameters.Add("@ReplaceConnection", SqlDbType.Bit).Value = data.TryGetProperty("connectionId", out _);
        }, "@PipelineId");
        MapWrite(group, "/pipelines/{id}/approval", "SetPipelineApproval",
            (command, data) => Flag(command, "@Approved", data, "approved"), "@PipelineId");
    }

    private static async Task<IResult> ReadWorkspace(HttpContext http, OperatorStore store, CancellationToken cancel)
    {
        var tokenHash = PortalSession.TokenHash(http);
        if (tokenHash is null) return SignedOut();

        await using var connection = await store.OpenConnection(cancel);
        using var command = Procedure(connection, "ReadRegistry", tokenHash);
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, cancel);
        if (!await reader.ReadAsync(cancel) || reader.IsDBNull(0))
            throw new InvalidOperationException("Workspace query did not return its JSON document.");
        return Results.Text(reader.GetString(0), contentType: "application/json; charset=utf-8");
    }

    // Procedures recheck session and role when reading or mutating rows. Check again before
    // password hashing so anonymous callers and staff cannot consume password-hasher work.
    private static void MapWrite(RouteGroupBuilder group, string path, string procedure,
        Action<SqlCommand, JsonElement> bind, string? routeParameter = null,
        bool returnsId = false, bool precheckOperator = false)
    {
        group.MapPost(path, async Task<IResult> (HttpContext http, OperatorStore store, CancellationToken cancel) =>
        {
            var tokenHash = PortalSession.TokenHash(http);
            if (tokenHash is null) return SignedOut();
            var data = await http.Request.ReadFromJsonAsync<JsonElement>(cancel);
            if (data.ValueKind != JsonValueKind.Object) return Invalid("Send a JSON object.");
            try
            {
                await using var connection = await store.OpenConnection(cancel);
                if (precheckOperator)
                {
                    using var check = Procedure(connection, "VerifyOperator", tokenHash);
                    await check.ExecuteNonQueryAsync(cancel);
                }

                using var command = Procedure(connection, procedure, tokenHash);
                if (routeParameter is not null)
                {
                    var id = PositiveId(http.Request.RouteValues["id"] as string);
                    command.Parameters.Add(routeParameter, SqlDbType.BigInt).Value = id;
                }
                bind(command, data);

                if (!returnsId)
                {
                    await command.ExecuteNonQueryAsync(cancel);
                    return Results.NoContent();
                }

                var result = await command.ExecuteScalarAsync(cancel);
                if (result is not long idValue || idValue < 1)
                    throw new InvalidOperationException("Insert did not return its record ID.");
                return Results.Json(new { id = idValue.ToString(CultureInfo.InvariantCulture) }, statusCode: 201);
            }
            catch (InputError error)
            {
                return Invalid(error.Message);
            }
        });
    }

    private static void Name(SqlCommand command, JsonElement data) =>
        Text(command, "@Name", RequiredText(data, "name", 160), 160);

    private static void CustomerId(SqlCommand command, JsonElement data) =>
        command.Parameters.Add("@CustomerId", SqlDbType.BigInt).Value = PositiveId(RequiredText(data, "customerId", 20));

    private static void PasswordHash(SqlCommand command, JsonElement data, string username)
    {
        if (!data.TryGetProperty("password", out var field) || field.ValueKind != JsonValueKind.String ||
            field.GetString() is not { Length: >= Operators.MinimumPasswordLength and <= Operators.MaximumPasswordLength } password)
            throw new InputError("Use a password of 15 to 128 characters.");
        Text(command, "@PasswordHash", Operators.Passwords.HashPassword(username, password), 512);
    }

    private static void ConnectionFields(SqlCommand command, JsonElement data)
    {
        Name(command, data);
        var raw = RequiredText(data, "baseUrl", 2048);
        const string prefix = "https://";
        bool valid = raw.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) &&
                     !raw.Any(c => char.IsWhiteSpace(c) || char.IsControl(c) || c is '?' or '#' or '\\') &&
                     Uri.TryCreate(raw, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps &&
                     uri.Host.Length > 0 && uri.UserInfo.Length == 0;
        if (valid)
        {
            // An empty userinfo marker (https://@example.com/) may be discarded by URI parsers.
            int end = raw.IndexOf('/', prefix.Length);
            valid = !raw.AsSpan(prefix.Length, (end == -1 ? raw.Length : end) - prefix.Length).Contains('@');
        }
        if (!valid) throw new InputError("Use an HTTPS base URL without credentials, a query or a fragment.");
        var type = RequiredText(data, "authType", 16);
        if (type is not ("none" or "apiKey" or "oauth2" or "signed"))
            throw new InputError("Select a supported authentication type.");
        Text(command, "@BaseUrl", raw, 2048);
        Text(command, "@AuthType", type, 16, SqlDbType.VarChar);
    }

    private static void PipelineFields(SqlCommand command, JsonElement data)
    {
        Name(command, data);
        string description = string.Empty;
        if (data.TryGetProperty("description", out var field))
        {
            if (field.ValueKind != JsonValueKind.String) throw new InputError("Enter a text description.");
            description = field.GetString()!.Trim();
            if (description.Length > 800) throw new InputError("Use up to 800 characters for the description.");
        }
        Text(command, "@Description", description, 2000);
        object connectionId = DBNull.Value;
        if (data.TryGetProperty("connectionId", out var linked) && linked.ValueKind != JsonValueKind.Null)
            connectionId = PositiveId(linked.ValueKind == JsonValueKind.String ? linked.GetString() : null);
        command.Parameters.Add("@ConnectionId", SqlDbType.BigInt).Value = connectionId;
    }

    private static long PositiveId(string? value)
    {
        if (value is null || !long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var id) || id < 1)
            throw new InputError("Select a valid workspace record.");
        return id;
    }

    private static string RequiredText(JsonElement data, string key, int maxLength)
    {
        if (!data.TryGetProperty(key, out var field) || field.ValueKind != JsonValueKind.String)
            throw new InputError("Enter a valid value for " + key + ".");
        var value = field.GetString()!.Trim();
        if (value.Length == 0 || value.Length > maxLength)
            throw new InputError("Enter a valid value for " + key + ".");
        return value;
    }

    private static void Flag(SqlCommand command, string parameter, JsonElement data, string key)
    {
        if (!data.TryGetProperty(key, out var flag) || flag.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new InputError("Select a valid status.");
        command.Parameters.Add(parameter, SqlDbType.Bit).Value = flag.GetBoolean();
    }

    private static void Text(SqlCommand command, string name, string value, int length, SqlDbType type = SqlDbType.NVarChar) =>
        command.Parameters.Add(name, type, length).Value = value;

    private static SqlCommand Procedure(SqlConnection connection, string name, byte[] tokenHash)
    {
        var command = new SqlCommand("airpc_workspace." + name, connection)
            { CommandType = CommandType.StoredProcedure, CommandTimeout = 20 };
        command.Parameters.Add("@TokenHash", SqlDbType.Binary, 32).Value = tokenHash;
        return command;
    }

    private static IResult SignedOut() => Results.Json(new { error = "Sign in to continue." }, statusCode: 401);
    private static IResult Invalid(string message) => Results.Json(new { error = message }, statusCode: 400);
    private sealed class InputError(string message) : Exception(message) { }
}
