"""erp_raw/*.parquet on ADLS -> MERGE into the existing Delta tables in Databricks (insert missing rows, update newer ones).

The tables in <catalog>.<schema> are shared with other notebooks, so this never drops a table and never changes its
schema. Per table, matching rows by key:
  * row not in the table          -> inserted
  * row in both, file row NEWER   -> updated (file _synced_at > table _synced_at). Rows with a NULL _row_hash (they
                                     came from Firebird, see firebird_merge.py) never overwrite an existing row.
  * row in both, otherwise        -> left alone, so a re-run changes nothing and creates no duplicates
  * row in the table, not in file -> deleted (erp_sync.py removed it), but only when the file still holds at least
                                     GUARD of the table's rows. A short or damaged file deletes nothing.
Keys: the catalog key for header tables; dtlkey or autokey for line tables. A line table with neither (serial numbers,
knock-offs, currency rates) is replaced as a whole, or per parent when the guard stops the deletes.
Stops with an error while erp_sync.py or firebird_merge.py is running (a RUNNING file under <source>/_staging/).
Columns the table does not have (e.g. `changed`) are ignored. Undo: DESCRIBE HISTORY <table>, then RESTORE TABLE.
Only the top-level erp_raw/*.parquet files are read: _backup/, _staging/ and firebird/ are skipped.

Run it on Databricks compute (the SQL warehouse cannot run PySpark):
  * notebook or job: upload this file and erp_catalog.json together, then call load(spark)
  * from your Mac with Databricks Connect (serverless): `python databricks_load.py`. The token is read from the
    macOS Keychain (service "databricks", name "token"), like the ERP keys in erp_sync.py. Store it once, typing it
    at the prompt (no quotes, nothing lands in shell history):
        uv run python -c "import keyring, getpass; keyring.set_password('databricks', 'token', getpass.getpass())"
    Never put the token in this file.
Do not run it while erp_sync.py or firebird_merge.py is writing the same files.
"""

import json
import os
import sys

SETTINGS = {
    "source": "abfss://erp@ninamaju.dfs.core.windows.net/erp_raw",  # same account/container/base_path as erp_sync.py
    "catalog": "dbw_ninamaju_dev",  # Unity Catalog name in this workspace
    "schema": "erp_raw",
    "host": "adb-7405607200337928.8.azuredatabricks.net",  # workspace host only (not a secret)
    "only": "",  # "" = every table, or e.g. "customer,currency" to try a few first
}


GUARD = 0.9  # shortcut: one fixed share for every table; make it a setting if a table legitimately shrinks more


def merge_one(spark, tgt, path, header_key):
    """MERGE one erp_raw file into its Delta table `tgt`. Returns a short text for the report."""
    df = spark.read.parquet(path)
    src = df.select(*[c for c in spark.table(tgt).columns if c in df.columns])  # the table's own columns only
    src.createOrReplaceTempView("erp_src")
    n_src, n_tgt = src.count(), spark.table(tgt).count()
    prune = n_tgt == 0 or n_src >= n_tgt * GUARD  # the file looks complete: rows missing from it are really gone
    note = "" if prune else f"; deletes skipped, file has {n_src:,} of {n_tgt:,} rows"
    key = header_key or next((k for k in ("dtlkey", "autokey") if k in src.columns), None)
    if key is None:  # line table without a row id
        if prune:  # the file is the whole table: one atomic replace also drops lines of removed parents
            from pyspark.sql import functions as F

            src.writeTo(tgt).overwrite(F.lit(True))
            return "table replaced"
        spark.sql(f"DELETE FROM {tgt} WHERE _parent_key IN (SELECT _parent_key FROM erp_src)")
        src.writeTo(tgt).append()
        return "lines replaced per parent" + note
    newer = "(s._synced_at > t._synced_at OR t._synced_at IS NULL)"
    if "_row_hash" in src.columns:
        newer += " AND s._row_hash IS NOT NULL"
    r = spark.sql(f"MERGE INTO {tgt} t USING erp_src s ON t.{key} = s.{key} "
                  f"WHEN MATCHED AND {newer} THEN UPDATE SET * WHEN NOT MATCHED THEN INSERT *"
                  + (" WHEN NOT MATCHED BY SOURCE THEN DELETE" if prune else "")).collect()[0]
    return f"updated {r['num_updated_rows']:,}, inserted {r['num_inserted_rows']:,}, deleted {r['num_deleted_rows']:,}" + note


def running_now(spark, source):
    """Paths of the RUNNING files erp_sync.py / firebird_merge.py leave while they write a table."""
    from pyspark.errors import AnalysisException

    try:
        return sorted(r.path for r in spark.read.format("binaryFile").load(source + "/_staging/*/RUNNING").select("path").collect())
    except AnalysisException:  # nothing matches: no _staging folder, or no run in progress
        return []


def load(spark, cfg=SETTINGS):
    here = os.path.dirname(os.path.abspath(globals().get("__file__", "x")))  # no __file__ in a notebook: use its folder
    with open(os.path.join(here, "erp_catalog.json")) as f:
        header_key = {m["table"]: m["key"] for m in json.load(f).values()}
    busy = running_now(spark, cfg["source"])
    if busy:
        raise RuntimeError(f"A sync is still writing these tables: {busy}. Wait for it, or delete the RUNNING file if it crashed.")
    want = {t.strip() for t in cfg["only"].split(",") if t.strip()}
    # binaryFile only lists the files here; "*.parquet" does not descend into _backup/ or firebird/
    files = spark.read.format("binaryFile").load(cfg["source"] + "/*.parquet").select("path").collect()
    failed, done = [], 0
    for path in sorted(r.path for r in files):
        table = path.rsplit("/", 1)[1][: -len(".parquet")]
        if want and table not in want:
            continue
        tgt = cfg["catalog"] + "." + cfg["schema"] + "." + table
        try:
            print(f"{table}: {merge_one(spark, tgt, path, header_key.get(table))}", flush=True)
            done += 1
        except Exception as e:  # noqa: BLE001 - one bad table must not stop the rest
            failed.append(table)
            print(f"{table}: FAILED {type(e).__name__}: {str(e).splitlines()[0][:300]}", flush=True)
    print(f"\n{done} tables merged, {len(failed)} failed")
    if not done and not failed:
        print("WARNING: no file matched the chosen tables, nothing was loaded")
    if failed:
        raise RuntimeError(f"Failed: {failed}")  # makes a Databricks job show as failed


def main(cfg=SETTINGS):
    import keyring
    from databricks.connect import DatabricksSession  # not needed inside a notebook: use load(spark) there

    token = keyring.get_password("databricks", "token")
    if not token:
        sys.exit("Databricks token not found in Keychain (service 'databricks', name 'token'). See the top of this file.")
    load(DatabricksSession.builder.remote(host=f"https://{cfg['host']}", token=token, serverless=True).getOrCreate(), cfg)


if __name__ == "__main__":
    main()
