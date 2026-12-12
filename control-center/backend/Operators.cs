using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Identity;
using Microsoft.Extensions.Options;

internal static class Operators
{
    public const int MinimumPasswordLength = 15;
    public const int MaximumPasswordLength = 128;
    public static readonly PasswordHasher<string> Passwords = new(Options.Create(
        new PasswordHasherOptions { IterationCount = 210_000 }));

    public static string? NormalizeUsername(string? input)
    {
        var name = input?.Trim();
        if (name is not { Length: >= 1 and <= 128 }) return null;
        foreach (var c in name)
        {
            if (!char.IsAsciiLetterOrDigit(c) && c is not ('.' or '_' or '@' or '+' or '-'))
                return null;
        }
        return name.ToLowerInvariant();
    }

    public static int PrintBootstrapSql()
    {
        if (Console.IsInputRedirected)
        {
            Console.Error.WriteLine("Open an interactive App Service SSH terminal to enter the password.");
            return 1;
        }
        Console.Error.Write("Operator username (1–128 letters, numbers, or . _ @ + -): ");
        var username = NormalizeUsername(Console.ReadLine());
        if (username is null)
        {
            Console.Error.WriteLine("The username contains an unsupported character or length.");
            return 1;
        }
        var password = ReadSecret("New operator password (15–128 characters; typing is hidden): ");
        if (password.Length is < MinimumPasswordLength or > MaximumPasswordLength)
        {
            Console.Error.WriteLine("Use a password between 15 and 128 characters.");
            return 1;
        }
        var confirmation = ReadSecret("Enter the password again: ");
        if (!string.Equals(password, confirmation, StringComparison.Ordinal))
        {
            Console.Error.WriteLine("The passwords differ. Run bootstrap again.");
            return 1;
        }
        var hash = Passwords.HashPassword(username, password);
        Console.Error.WriteLine("Run this statement in the api-portal SQL Query editor as its administrator. Keep the hash private.");
        // Both strings are restricted to SQL-literal-safe alphabets (username and Base64).
        Console.WriteLine($"EXEC airpc_auth.BootstrapOperator @Username=N'{username}', @PasswordHash=N'{hash}';");
        return 0;
    }

    private static string ReadSecret(string prompt)
    {
        Console.Error.Write(prompt);
        var input = new StringBuilder();
        while (true)
        {
            var key = Console.ReadKey(intercept: true);
            if (key.Key == ConsoleKey.Enter) break;
            if (key.Key == ConsoleKey.Backspace && input.Length != 0) input.Length--;
            else if (!char.IsControl(key.KeyChar)) input.Append(key.KeyChar);
        }
        Console.Error.WriteLine();
        return input.ToString();
    }

    // The dummy verifier has exactly the same format and work factor as a real verifier.
    public static string NewDummyHash() =>
        Passwords.HashPassword("", Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)));
}
