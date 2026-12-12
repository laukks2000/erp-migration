# erp-migration

Moves SQL Account ERP data into Azure Data Lake as Parquet, then into Databricks.

## The three jobs (run in this order)

1. **`erp_sync.py`**: ERP API to `erp_raw/<table>.parquet`. Reads the ERP only. Settings are at the top of the file.
   Set `push_databricks` to `True` (or tick "Also push to Databricks" under Advanced in the web form) to run job 3 for
   those tables right after the files are saved. Default is off: Azure only.
2. **`firebird_merge.py`**: adds history from a full Firebird dump (`erp_raw/firebird/parts/`) to those files.
   Dry run by default. Add the word `apply` to write: `uv run python firebird_merge.py apply`.
3. **`databricks_load.py`**: merges the `erp_raw` files into the Delta tables in Databricks. It inserts new rows,
   updates newer ones, and deletes rows that left the file (only if the file still has 90% of the table).

Do not run one job while another is writing the same files. `databricks_load.py` refuses to start if it sees a
`RUNNING` file in `erp_raw/_staging/`.

## Web form

`uv run python app.py`, then open http://127.0.0.1:8765. It runs jobs 1 and 3 with a form instead of editing
SETTINGS. It listens on this Mac only and has no login.

## Needs

- `az login` (Azure Storage access).
- ERP keys in the macOS Keychain: service `sqlaccount-api`.
- Databricks token in the Keychain: service `databricks`, name `token`. How to store it is at the top of `databricks_load.py`.

## Checks (no network needed)

`uv run python test_erp_sync.py`, `uv run python firebird_merge.py selftest`, `uv run python app.py selftest`.
