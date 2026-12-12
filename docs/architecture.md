# Architecture

One control center, one sync engine, many customers. Today there is one customer and everything runs on one Mac.

| Part | Today (exists) | Planned (not built) |
|---|---|---|
| Sign-in | `az login` for Azure, a personal token for Databricks. The local web form has no login | One Entra ID sign-in for the control center |
| Customer list | A folder per customer: `customers/<name>/customer.json` | A customer registry the control center reads |
| Storage | Ninamaju: storage account `ninamaju`, container `erp` | A separate storage container per customer |
| Databricks | Ninamaju: catalog `dbw_ninamaju_dev`, schema `erp_raw` | A separate catalog per customer |
| ERP keys | macOS Keychain | Azure Key Vault |
| Running the engine | By hand on the Mac (command line or local web form) | A scheduled cloud job |
| Web app | `engine/app.py`, a local form for one customer. `control-center/` is a placeholder | The control center on top of the engine and the registry |

## Data flow (today)

```
SQL Account ERP --(HTTP GET only)--> erp_sync.py --> Parquet on ADLS Gen2 (erp_raw/) --> databricks_load.py --> Delta tables
                                                        ^
                              Firebird dump parts --> firebird_merge.py
```

The Parquet files are the source of truth for the Databricks tables.

## To solve before the planned parts work

- **Locks.** A table lock is "check, then write". Two runs starting in the same second both get it. A scheduler needs an
  atomic lock.
- **Sign-in in the cloud.** The engine signs in to Azure with your `az login` and reads keys from the Keychain. A cloud job
  needs a managed identity and Key Vault instead.
- **Databricks token.** There is one Keychain entry (`databricks` / `token`), not one per customer.
- **Web form.** It only runs the default customer.
