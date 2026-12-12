# erp-migration

Moves SQL Account ERP data into Azure Data Lake as Parquet, then into Databricks.

## The three jobs (run in this order)

1. **`erp_sync.py`**: ERP API to `erp_raw/<table>.parquet`. Reads the ERP only. Settings are at the top of the file.
   With `push_databricks` on (the default; the "Also push to Databricks" box under Advanced in the web form) it runs job 3 for
   those tables right after the files are saved. Turn it off to save to Azure only.
2. **`firebird_merge.py`**: adds history from a full Firebird dump (`erp_raw/firebird/parts/`) to those files.
   Dry run by default. Add the word `apply` to write: `uv run python firebird_merge.py apply`.
3. **`databricks_load.py`**: merges the `erp_raw` files into the Delta tables in Databricks. It inserts new rows,
   updates newer ones, and deletes rows that left the file (only if the file still has 90% of the table).

Locks: while a job writes or loads a table it keeps a `RUNNING` file for that table only (`erp_raw/_staging/<table>/RUNNING`)
and removes it when it ends. Another sync or push of the same table waits (and says who holds it), other tables are not
affected, so two computers can work on different tables at once. A lock older than 24 hours is treated as dead. If a run
was killed, delete its `RUNNING` file in Azure.

## Web form

`uv run python app.py`, then open http://127.0.0.1:8765. It runs jobs 1 and 3 with a form instead of editing
SETTINGS. It listens on this Mac only and has no login.
The language picker (top right) switches the page between English, Bahasa Melayu and 中文; the choice is remembered in the
browser. The job log lines stay in English.

## Needs

- `az login` (Azure Storage access).
- ERP keys in the macOS Keychain: service `sqlaccount-api`.
- Databricks token in the Keychain: service `databricks`, name `token`. How to store it is at the top of `databricks_load.py`.

## Checks (no network needed)

`uv run python test_erp_sync.py`, `uv run python firebird_merge.py selftest`, `uv run python app.py selftest`.
