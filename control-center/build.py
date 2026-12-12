"""Package this portal for an Azure API deployment and a Netlify folder upload."""
import argparse
from pathlib import Path
import re
from zipfile import ZIP_DEFLATED, ZipFile

PROJECT = Path(__file__).resolve().parent
SITE = PROJECT / "site"
MIGRATIONS = ["03-identity.sql", "04-registry.sql", "05-erp-setup.sql"]
NETLIFY_ARCHIVE = "AIRPC-Netlify-database-site.zip"
AZURE_ARCHIVE = "AIRPC-Azure-database-portal.zip"
SQL_FILE = "AIRPC-upgrade-03-to-05.sql"


def render_html():
    page = (SITE / "index.html").read_text(encoding="utf-8")
    scripts = []

    def stylesheet(match):
        css = (SITE / match[1]).read_text(encoding="utf-8")
        return "<style>\n" + css + "\n</style>"

    def script(match):
        content = (SITE / match[1]).read_text(encoding="utf-8")
        if "</script" in content.lower():
            raise ValueError(f"Inline script contains a closing tag: {match[1]}")
        scripts.append("<script>\n" + content + "\n</script>")
        return ""

    page = re.sub(r'<link rel="stylesheet" href="([\w.-]+\.css)">', stylesheet, page)
    page = re.sub(r'<script defer src="([\w.-]+\.js)"></script>', script, page)
    if not scripts or page.count("</body>") != 1:
        raise ValueError("The entry page does not have the expected script tags and body")
    return page.replace("</body>", "\n".join(scripts) + "\n</body>")


def migration_sql():
    header = ("-- Combined script for sqlcmd with -b and -d api-portal.\n"
              "-- In the Azure portal Query editor, open the separate numbered SQL files\n"
              "-- and run 03-identity.sql, 04-registry.sql and 05-erp-setup.sql in order.\n"
              "-- This upgrade requires the existing 01 login and 02 workspace schemas.\n")
    batches = [(PROJECT / "sql" / name).read_text(encoding="utf-8").rstrip()
               for name in MIGRATIONS]
    tables = [
        ("Customers", "Customer"), ("Staff directory", "StaffMember"),
        ("API connections", "ApiConnection"), ("Pipelines", "Pipeline"),
        ("Saved ERP setups", "ErpSetup"), ("Run history", "PipelineRun"), ("ERP log lines", "ErpLog")
    ]
    verify = "\nUNION ALL\n".join(
        f"SELECT N'{label}' AS Section, COUNT_BIG(*) AS SavedRows FROM airpc_workspace.{table}"
        for label, table in tables)
    return header + "\nGO\n".join([*batches, verify + ";"]) + "\nGO\n"


def package(output):
    output.mkdir(parents=True, exist_ok=True)
    for name in MIGRATIONS:
        (output / name).write_bytes((PROJECT / "sql" / name).read_bytes())
    public = output / "airpc-site"
    public.mkdir(exist_ok=True)
    html = render_html()
    for path in [public / "index.html", PROJECT / "backend/wwwroot/index.html"]:
        path.write_text(html, encoding="utf-8")
    for name in ["_redirects", "_headers"]:
        (public / name).write_bytes((SITE / name).read_bytes())
    with ZipFile(output / NETLIFY_ARCHIVE, "w", ZIP_DEFLATED) as archive:
        for name in ["index.html", "_redirects", "_headers"]:
            archive.write(public / name, name)
    upgrade = output / SQL_FILE
    upgrade.write_text(migration_sql(), encoding="utf-8")
    with ZipFile(output / AZURE_ARCHIVE, "w", ZIP_DEFLATED) as archive:
        for name in ["README.md", "deploy.sh", "build.py"]:
            archive.write(PROJECT / name, name)
        for name in ["backend", "sql", "site", "tests"]:
            for path in sorted((PROJECT / name).rglob("*")):
                relative = path.relative_to(PROJECT)
                if (path.is_file() and not any(p.startswith(".") or p in ("bin", "obj", "__pycache__") for p in relative.parts)):
                    archive.write(path, str(relative))
        archive.write(upgrade, "sql/" + SQL_FILE)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=PROJECT / "dist")
    package(parser.parse_args().output.resolve())
