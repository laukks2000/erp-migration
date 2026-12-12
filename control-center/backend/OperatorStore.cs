using System.Data;
using Microsoft.Data.SqlClient;

internal sealed record LoginRow(long UserId, string Username, string PasswordHash, Guid AuthVersion, bool CanAttempt, long? CustomerId);
internal sealed record SessionRow(string Username, string Role, long? CustomerId, DateTimeOffset ExpiresUtc);

internal sealed class OperatorStore
{
    private readonly string connectionString;

    public OperatorStore(IConfiguration configuration)
    {
        var server = configuration["AIRPC_SQL_SERVER"];
        var database = configuration["AIRPC_SQL_DATABASE"];
        if (server is null || Uri.CheckHostName(server) != UriHostNameType.Dns ||
            !server.EndsWith(".database.windows.net", StringComparison.OrdinalIgnoreCase) ||
            string.IsNullOrWhiteSpace(database) || database.Length > 128)
            throw new InvalidOperationException("Configure AIRPC_SQL_SERVER and AIRPC_SQL_DATABASE.");

        connectionString = new SqlConnectionStringBuilder
        {
            DataSource = $"tcp:{server},1433",
            InitialCatalog = database,
            Authentication = SqlAuthenticationMethod.ActiveDirectoryManagedIdentity,
            Encrypt = SqlConnectionEncryptOption.Mandatory,
            TrustServerCertificate = false,
            ConnectTimeout = 15,
            MaxPoolSize = 20,
            ApplicationName = "AIRPC workspace",
        }.ConnectionString;
    }

    public async Task<SqlConnection> OpenConnection(CancellationToken cancel)
    {
        var connection = new SqlConnection(connectionString);
        try
        {
            await connection.OpenAsync(cancel);
            return connection;
        }
        catch
        {
            await connection.DisposeAsync();
            throw;
        }
    }

    private static SqlCommand Procedure(SqlConnection connection, string name) =>
        new("airpc_auth." + name, connection) { CommandType = CommandType.StoredProcedure, CommandTimeout = 20 };

    private static void BindAttempt(SqlCommand command, LoginRow user)
    {
        command.Parameters.Add("@UserId", SqlDbType.BigInt).Value = user.UserId;
        command.Parameters.Add("@ExpectedHash", SqlDbType.NVarChar, 512).Value = user.PasswordHash;
        command.Parameters.Add("@ExpectedVersion", SqlDbType.UniqueIdentifier).Value = user.AuthVersion;
    }

    private static void BindToken(SqlCommand command, byte[] tokenHash) =>
        command.Parameters.Add("@TokenHash", SqlDbType.Binary, 32).Value = tokenHash;

    public async Task<LoginRow?> ReadLogin(string username, CancellationToken cancel)
    {
        await using var connection = await OpenConnection(cancel);
        using var command = Procedure(connection, "ReadWorkspaceLogin");
        command.Parameters.Add("@Username", SqlDbType.NVarChar, 128).Value = username;
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, cancel);
        if (!await reader.ReadAsync(cancel)) return null;
        return new LoginRow(reader.GetInt64(reader.GetOrdinal("UserId")), reader.GetString(reader.GetOrdinal("Username")),
            reader.GetString(reader.GetOrdinal("PasswordHash")), reader.GetGuid(reader.GetOrdinal("AuthVersion")),
            reader.GetBoolean(reader.GetOrdinal("CanAttempt")), GetCustomerId(reader));
    }

    public async Task RecordFailure(LoginRow user, CancellationToken cancel)
    {
        await using var connection = await OpenConnection(cancel);
        using var command = Procedure(connection, user.CustomerId.HasValue ? "RecordStaffFailure" : "RecordFailure");
        BindAttempt(command, user);
        await command.ExecuteNonQueryAsync(cancel);
    }

    private static long? GetCustomerId(SqlDataReader reader)
    {
        var column = reader.GetOrdinal("CustomerId");
        return reader.IsDBNull(column) ? null : reader.GetInt64(column);
    }

    private static DateTimeOffset GetExpiry(SqlDataReader reader) =>
        DateTime.SpecifyKind(reader.GetDateTime(reader.GetOrdinal("ExpiresUtc")), DateTimeKind.Utc);

    public async Task<SessionRow?> StartSession(LoginRow user, byte[] tokenHash, CancellationToken cancel)
    {
        await using var connection = await OpenConnection(cancel);
        using var command = Procedure(connection, user.CustomerId.HasValue ? "StartStaffSession" : "StartSession");
        BindAttempt(command, user);
        BindToken(command, tokenHash);
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, cancel);
        if (!await reader.ReadAsync(cancel)) return null;
        return new SessionRow(reader.GetString(reader.GetOrdinal("Username")), user.CustomerId.HasValue ? "staff" : "operator",
            user.CustomerId, GetExpiry(reader));
    }

    public async Task<SessionRow?> ReadSession(byte[] tokenHash, CancellationToken cancel)
    {
        await using var connection = await OpenConnection(cancel);
        using var command = Procedure(connection, "ReadWorkspaceSession");
        BindToken(command, tokenHash);
        await using var reader = await command.ExecuteReaderAsync(CommandBehavior.SingleRow, cancel);
        if (!await reader.ReadAsync(cancel)) return null;
        return new SessionRow(reader.GetString(reader.GetOrdinal("Username")), reader.GetString(reader.GetOrdinal("Role")),
            GetCustomerId(reader), GetExpiry(reader));
    }

    public async Task EndSession(byte[] tokenHash, CancellationToken cancel)
    {
        await using var connection = await OpenConnection(cancel);
        using var command = Procedure(connection, "EndWorkspaceSession");
        BindToken(command, tokenHash);
        await command.ExecuteNonQueryAsync(cancel);
    }
}
