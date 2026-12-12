"""Offline checks for erp_sync.py: retry of a non-JSON reply, and deletes inside the scanned window.

Run:  uv run python test_erp_sync.py      (no ERP or Azure access needed)
"""

import datetime as dt
import json
import tempfile

import pyarrow as pa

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
