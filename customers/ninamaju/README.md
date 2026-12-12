# Ninamaju

`customer.json` holds everything specific to this customer. **No secrets in it, ever.**

| Field | Meaning |
|---|---|
| `storage_account`, `container`, `base_path` | Where the Parquet files go on Azure Data Lake Storage Gen2 |
| `keychain_service` | Name of the macOS Keychain entry holding the ERP keys (the name only, not the keys) |
| `api_host`, `api_region`, `api_service` | The SQL Account API |
| `databricks.catalog`, `databricks.schema`, `databricks.host` | Where the Delta tables live |
| `modules` | What this customer uses: `erp_migration`. Recorded only; no code reads it yet |

Run settings (which ERP tables, dates, workers, pause, apply) are in the `SETTINGS` block of each script, not here.
