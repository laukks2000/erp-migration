"""Offline checks for erp_sync.py: retry of a non-JSON reply, and deletes inside the scanned window.

Run:  uv run python engine/tests/test_local.py      (no ERP or Azure access needed)
"""

import datetime as dt
import json
import sys
import tempfile
from pathlib import Path

import pyarrow as pa

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # the engine modules are flat in engine/

import erp_sync as es

# ---- fix 6: HTTP 200 with an HTML page is retried, not fatal
class R:
    def __init__(s, status, text, js=None): s.status_code, s.text, s.content, s._js, s.headers = status, text, text.encode(), js, {}
    def json(s):
        if s._js is None: raise json.JSONDecodeError("Expecting value", s.text, 0)
        return s._js
seq = [R(200, "<html>maintenance</html>"), R(200, '{"data":[{"a":1}]}', {"data":[{"a":1}]})]
c = es.ErpClient("https://x", "a", "b", "r", "s", max_tries=3)
c.http.get = lambda url, headers, timeout: seq.pop(0)
es.time.sleep = lambda s: None
assert c.get("/p") == {"data": [{"a": 1}]} and not seq
c2 = es.ErpClient("https://x", "a", "b", "r", "s", max_tries=2); c2.http.get = lambda url, headers, timeout: R(200, "<html>")
try: c2.get("/p"); raise SystemExit("should have failed")
except es.ErpApiError as e: assert "not JSON" in str(e), e
print("fix 6 OK: retried then succeeded; gave a clear error when it never recovers")

# ---- fix 4: a record deleted in the ERP inside the window is now removed (and one outside is untouched)
cat = {"doc": {"kind": "document", "table": "doc", "key": "dockey", "children": {},
               "columns": [{"name": "dockey", "type": "BIGINT"}, {"name": "docdate", "type": "DATE"}]}}
st = es.LocalStorage(tempfile.mkdtemp())
cfg = dict(es.SETTINGS, base_path="b", date_from="2025-01-01", date_to="2025-01-01", pause_seconds=0, max_workers=1, chunk_size=100, recheck_days=0, full_refresh=False)
day = lambda d: dt.date.fromisoformat(d)
rows = [{"dockey": i, "docdate": "2025-01-01"} for i in range(1, 21)]            # 20 in the window
class Erp:
    def __init__(s, rows): s.rows = rows
    def get(s, path, params=None):
        got = [r for r in s.rows if r["docdate"] == params["docdate"]][params["offset"]:params["offset"] + 50]
        return {"pagination": {"limit": 50}, "data": got}
es._sync_module(Erp(rows), st, cat, "doc", dict(cfg))                              # first load: 20 rows
outside = pa.table({"dockey": pa.array([99], pa.int64()), "docdate": pa.array([day("2024-06-01")], pa.date32()),
                    "_row_hash": ["x"], "_synced_at": pa.array([dt.datetime.now(dt.UTC)], pa.timestamp("us", tz="UTC"))})
cur = es.read_parquet(st, "b/doc.parquet"); es.write_parquet(st, "b/doc.parquet", pa.concat_tables([cur, outside.cast(cur.schema)]))
s = es._sync_module(Erp([r for r in rows if r["dockey"] != 7]), st, cat, "doc", dict(cfg))   # ERP now lacks dockey 7
keys = sorted(es.read_parquet(st, "b/doc.parquet")["dockey"].to_pylist())
assert s["deleted"] == 1 and 7 not in keys and 99 in keys and len(keys) == 20, (s["deleted"], keys)
print("fix 4 OK: deleted 1 inside the window, kept the record dated outside it")

# ---- the delete guard: a short ERP answer deletes nothing; guard 0 would have deleted all
ex = {k: "h" for k in range(10)}
ch, de, w = es.plan_changes({}, ex, False, 90)
assert de == [] and w, "empty ERP answer must not delete"
assert es.plan_changes({k: "h" for k in range(9)}, ex, False, 90)[1] == [9]
assert len(es.plan_changes({}, ex, False, 0)[1]) == 10  # why app.py refuses guard 0
print("guard OK")

# ---- push to Databricks: which files are named, and what a failed push does to the run
cat2 = {"doc": {"table": "doc", "children": {"lines": {"table": "doc_lines"}}}, "tag": {"table": "tag", "children": {}}}
assert es.push_tables(cat2, ["doc", "tag"]) == "doc,doc_lines,tag"
import databricks_load as dl
seen = {}
dl.main = lambda c: seen.update(c)
es.push_databricks(dict(es.SETTINGS, catalog="c", schema="s", host="h.azuredatabricks.net"), es.LocalStorage("/x"), cat2, ["doc"])
assert seen["only"] == "doc,doc_lines" and seen["source"] == "/x/erp_raw" and seen["catalog"] == "c", seen
print("push OK")

# ---- recheck_days: a line-only edit on a document inside the last N days is picked up, even if the period is just yesterday
today = es.parse_day("today")
d1, d5 = (today - dt.timedelta(days=1)).isoformat(), (today - dt.timedelta(days=5)).isoformat()
cat3 = {"doc": {"kind": "document", "table": "doc", "key": "dockey", "columns": [{"name": "dockey", "type": "BIGINT"}, {"name": "docdate", "type": "DATE"}],
                "children": {"lines": {"table": "doc_lines", "columns": [{"name": "dtlkey", "type": "BIGINT"}, {"name": "qty", "type": "BIGINT"}]}}}}
heads = [{"dockey": 1, "docdate": d1}, {"dockey": 2, "docdate": d5}]
qty = {1: 10, 2: 20}
class Erp3:
    def get(s, path, params=None):
        if params and "docdate" in params:
            return {"pagination": {"limit": 50}, "data": [h for h in heads if h["docdate"] == params["docdate"]][params["offset"]:]}
        k = int(path.rsplit("/", 1)[1])
        return {"data": dict(heads[k - 1], lines=[{"dtlkey": k * 10, "qty": qty[k]}])}
st3 = es.LocalStorage(tempfile.mkdtemp())
c3 = dict(es.SETTINGS, base_path="b", pause_seconds=0, max_workers=1, chunk_size=100, full_refresh=False, recheck_days=0, date_from=d5, date_to=d1)
es._sync_module(Erp3(), st3, cat3, "doc", dict(c3))                                # first load: both documents and their lines
qty[2] = 99                                                                        # a line of document 2 is edited in the ERP; its header does not change
es._sync_module(Erp3(), st3, cat3, "doc", dict(c3, date_from=d1, date_to=d1))      # period = yesterday only, no recheck: document 2 is out of reach
assert {r["dtlkey"]: r["qty"] for r in es.read_parquet(st3, "b/doc_lines.parquet").to_pylist()}[20] == 20
es._sync_module(Erp3(), st3, cat3, "doc", dict(c3, date_from=d1, date_to=d1, recheck_days=7))   # same period, recheck 7 days
got = {r["dtlkey"]: r["qty"] for r in es.read_parquet(st3, "b/doc_lines.parquet").to_pylist()}
assert got == {10: 10, 20: 99}, got
print("recheck OK")

# ---- Databricks: when a file may delete rows, and which locks block a push
import databricks_load as dl
assert dl.should_prune(0, 0) and dl.should_prune(5, 0)                 # empty table: nothing to protect
assert dl.should_prune(90, 100) and not dl.should_prune(89, 100)       # 90% is the line
assert not dl.should_prune(0, 10)                                      # an empty file never deletes a filled table
now = dt.datetime.now(dt.UTC)
lock = lambda ep, hours: (f"abfss://c@a.dfs.core.windows.net/erp_raw/_staging/{ep}/RUNNING", json.dumps({"host": "AirPC2", "since": (now - dt.timedelta(hours=hours)).isoformat()}).encode())
items = [lock("batch", 1), lock("customer", 1), lock("old", 30), (lock("bad", 0)[0], b"not json")]
paths = lambda want: [p.split("/")[-2] for p in dl.fresh_locks(items, want, now)]
assert paths({"customer", "customer_sdsbranch"}) == ["customer"]       # only the tables being pushed count (a line table maps to its parent)
assert paths({"currency"}) == []                                       # AirPC2 on `batch` does not block currency
assert paths(set()) == ["bad", "batch", "customer"]                    # push of everything: all live locks; the 30 h one is dead, the unreadable one counts
# take_locks: all or nothing, so two computers can work on different tables
ls = es.LocalStorage(tempfile.mkdtemp())
lc = {"base_path": "b"}
held = es.take_locks(ls, lc, ["x", "y"])
try:
    es.take_locks(ls, lc, ["z", "x"]); raise SystemExit("x is locked: should have failed")
except es.ErpApiError:
    pass
assert not ls.exists("b/_staging/z/RUNNING"), "z must not stay locked when the set could not be taken"
assert es.take_locks(ls, lc, ["z"])                                    # a different table is free while x and y are held
for p in held:
    es.release_lock(ls, p)
assert es.take_locks(ls, lc, ["x"])                                    # free again once released
print("locks OK")

# ---- customer config and command line: nothing here touches the network
import customer
import firebird_merge as fm

assert es.cli([]) == es.cli(["--customer", "ninamaju"])
assert es.cli([])["storage_account"] == "ninamaju" and es.cli([])["catalog"] == dl.SETTINGS["catalog"]
assert es.cli([])["modules"] == es.SETTINGS["modules"]                  # customer.json's "modules" must not replace the ERP tables
assert dl.cli([])["source"] == "abfss://erp@ninamaju.dfs.core.windows.net/erp_raw"
assert fm.cli([])[1]["apply"] is False and fm.cli(["--apply"])[1]["apply"] is True and fm.cli(["selftest"])[0]
for bad in (["apply"], ["--app"]):                                       # only the full --apply writes
    try:
        fm.cli(bad); raise AssertionError(bad)
    except SystemExit:
        pass
for name in ("nobody", "../ninamaju"):
    try:
        customer.load(name); raise AssertionError(name)
    except SystemExit as e:
        assert "No config" in str(e), e
print("config OK")
