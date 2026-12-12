using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Data.SqlClient;
using Microsoft.Net.Http.Headers;

if (args.Length > 0 && args[0] == "bootstrap")
    return Operators.PrintBootstrapSql();


var builder = WebApplication.CreateBuilder(args);
builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = 256 * 1024);
builder.Services.AddSingleton<OperatorStore>();
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = async (rejected, _) =>
    {
        rejected.HttpContext.Response.Headers.RetryAfter = "60";
        await Error(429, "Too many sign-in attempts. Try again in a minute.").ExecuteAsync(rejected.HttpContext);
    };
    // One shared budget per app instance also covers made-up usernames behind the Netlify proxy.
    options.AddFixedWindowLimiter("operator-login", limit =>
    {
        limit.PermitLimit = 30;
        limit.Window = TimeSpan.FromMinutes(1);
        limit.QueueLimit = 0;
    });
});

var allowedOrigins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
if (builder.Configuration["AIRPC_PUBLIC_ORIGIN"] is { Length: > 0 } publicOrigin)
    allowedOrigins.Add(TrustedOrigin(publicOrigin));
if (builder.Configuration["WEBSITE_HOSTNAME"] is { Length: > 0 } appHost)
    allowedOrigins.Add(TrustedOrigin("https://" + appHost));
var dummyHash = Operators.NewDummyHash();
var app = builder.Build();

app.Use(async (context, next) =>
{
    var headers = context.Response.Headers;
    headers["X-Content-Type-Options"] = "nosniff";
    headers["X-Frame-Options"] = "DENY";
    headers["Referrer-Policy"] = "same-origin";
    headers.CacheControl = "no-store";
    try
    {
        if (context.Request.Path.StartsWithSegments("/api") && HttpMethods.IsPost(context.Request.Method))
        {
            var origin = context.Request.Headers.Origin;
            if (origin.Count != 1 || origin[0] is not string value || !allowedOrigins.Contains(value))
            {
                await Error(403, "Open the portal at its configured HTTPS address.").ExecuteAsync(context);
                return;
            }
            if (!MediaTypeHeaderValue.TryParse(context.Request.ContentType, out var mediaType) ||
                !string.Equals(mediaType.MediaType.Value, "application/json", StringComparison.OrdinalIgnoreCase))
            {
                await Error(415, "Use an application/json request.").ExecuteAsync(context);
                return;
            }
        }
        await next();
    }
    catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested) { }
    catch (JsonException)
    {
        await Error(400, "Send a valid JSON object.").ExecuteAsync(context);
    }
    catch (BadHttpRequestException ex)
    {
        await Error(ex.StatusCode, "Invalid request.").ExecuteAsync(context);
    }
    catch (SqlException ex) when (!context.Response.HasStarted && ex.Number is 51100 or 51101 or 51103 or 51104 or 51109)
    {
        var (status, message) = ex.Number switch
        {
            51100 => (400, "Check the submitted values."),
            51101 => (401, "Sign in to continue."),
            51103 => (403, "Your account is not authorized for this action."),
            51104 => (404, "The requested record is unavailable."),
            _ => (409, "This change conflicts with an existing record or the current state. Refresh and try again.")
        };
        await Error(status, message).ExecuteAsync(context);
    }
    catch (Exception ex) when (!context.Response.HasStarted)
    {
        // Log a diagnostic code without request bodies, credentials, tokens, or provider error messages.
        app.Logger.LogError("Portal request failed. Category {Category}, SQL code {SqlCode}, trace {TraceId}.",
            ex.GetType().Name, (ex as SqlException)?.Number, context.TraceIdentifier);
        await Error(503, "The portal is temporarily unavailable.").ExecuteAsync(context);
    }
});
app.UseDefaultFiles();
app.UseStaticFiles();
app.UseRouting();
app.UseRateLimiter();

app.MapGet("/api/health", () => Results.Ok(new { status = "ok" }));

app.MapPost("/api/login", async (HttpContext http, OperatorStore database, CancellationToken cancel) =>
{
    var input = await http.Request.ReadFromJsonAsync<LoginInput>(cancel);
    var username = Operators.NormalizeUsername(input?.Username);
    if (username is null || input?.Password is not { Length: >= 1 and <= Operators.MaximumPasswordLength } password)
        return Denied();
    var user = await database.ReadLogin(username, cancel);
    var active = user is { CanAttempt: true };
    var verification = Operators.Passwords.VerifyHashedPassword(username, active ? user!.PasswordHash : dummyHash, password);
    if (!active || verification == PasswordVerificationResult.Failed)
    {
        // After verification, keep the failure even if the client has already disconnected.
        if (active) await database.RecordFailure(user!, CancellationToken.None);
        return Denied();
    }

    var token = RandomNumberGenerator.GetBytes(32);
    var session = await database.StartSession(user!, SHA256.HashData(token), cancel);
    if (session is null) return Denied();
    http.Response.Cookies.Append(PortalSession.CookieName, WebEncoders.Base64UrlEncode(token), SessionCookie(session.ExpiresUtc));
    return Identity(session);
}).RequireRateLimiting("operator-login");

app.MapGet("/api/me", async (HttpContext http, OperatorStore database, CancellationToken cancel) =>
{
    var tokenHash = PortalSession.TokenHash(http);
    var session = tokenHash is null ? null : await database.ReadSession(tokenHash, cancel);
    return session is null ? Error(401, "Sign in to continue.") : Identity(session);
});

app.MapPost("/api/logout", async (HttpContext http, OperatorStore database, CancellationToken cancel) =>
{
    var body = await http.Request.ReadFromJsonAsync<JsonElement>(cancel);
    if (body.ValueKind != JsonValueKind.Object)
        return Error(400, "Send a JSON object.");
    var tokenHash = PortalSession.TokenHash(http);
    if (tokenHash is not null) await database.EndSession(tokenHash, CancellationToken.None);
    http.Response.Cookies.Delete(PortalSession.CookieName, SessionCookie());
    return Results.NoContent();
});

app.MapRegistryEndpoints();
app.MapErpEndpoints();

await app.RunAsync();
return 0;

static string TrustedOrigin(string configured)
{
    if (!Uri.TryCreate(configured, UriKind.Absolute, out var uri) || uri.Scheme != "https" ||
        uri.UserInfo.Length > 0 || uri.AbsolutePath != "/" || uri.Query.Length > 0 || uri.Fragment.Length > 0)
        throw new InvalidOperationException("Configure a valid HTTPS origin without a path or query.");
    return uri.GetLeftPart(UriPartial.Authority);
}

static CookieOptions SessionCookie(DateTimeOffset? expiry = null) => new()
{
    HttpOnly = true, Secure = true, Path = "/", SameSite = Microsoft.AspNetCore.Http.SameSiteMode.Lax, Expires = expiry
};

static IResult Error(int status, string error) => Results.Json(new { error }, statusCode: status);
static IResult Denied() => Error(401, "The username or password was not accepted.");
static IResult Identity(SessionRow row) => row.CustomerId is long customerId
    ? Results.Ok(new { username = row.Username, role = row.Role, customerId = customerId.ToString(System.Globalization.CultureInfo.InvariantCulture) })
    : Results.Ok(new { username = row.Username, role = row.Role });
internal sealed record LoginInput(string? Username, string? Password);

internal static class PortalSession
{
    internal const string CookieName = "__Host-airpc_session";
    internal static byte[]? TokenHash(HttpContext http)
    {
        var encoded = http.Request.Cookies[CookieName];
        if (encoded is not { Length: 43 }) return null;
        try
        {
            var token = WebEncoders.Base64UrlDecode(encoded);
            return token.Length == 32 && WebEncoders.Base64UrlEncode(token) == encoded ? SHA256.HashData(token) : null;
        }
        catch (FormatException) { return null; }
    }
}
