"""Firebird parts -> erp_raw tables (insert-only; runs on your Mac, same Azure login as erp_sync.py).

Reads <base>/firebird/parts/<FIREBIRD_TABLE>/part-*.parquet and adds the rows that erp_raw does not have yet to
<base>/<table>.parquet. Which folder feeds which table is the explicit MAP below (column names cannot tell
SL_SO from PH_PO apart: sales and purchase documents have identical columns).

How duplicates are avoided: by KEY, never by _row_hash.
  * _row_hash in erp_sync.py is sha256 of the ERP API's JSON record. A Firebird row has no such JSON, so the
    hash cannot be rebuilt (the values even differ: DOCAMT scale, API-only columns). So Firebird rows get
    _row_hash = NULL. erp_sync then sees "NULL != fresh hash" = changed, refetches that record and replaces it BY KEY
    (merge() drops the old key, then appends): the Firebird row is overwritten, never duplicated.
  * A key already in erp_raw is left alone: the API row is newer and carries the real _row_hash. Nothing is
    updated or deleted here.
  * Line tables follow erp_sync's rule (replace by parent): lines are added only for parents that are NEW from
    Firebird and have no lines yet. Lines are written before the header, so a crashed run is simply re-run.
  * The same RUNNING lock as erp_sync.py is taken per ERP table, so the two scripts never write one table together.

Cost to know: a full-history erp_sync run refetches every Firebird-origin header (1 ERP call each). Daily
windowed runs only touch the days they cover.

Run:   uv run python engine/firebird_merge.py --customer ninamaju          (dry run: reads Azure, writes nothing,
                                                                          prints what it would add)
       add `--apply` to write:  uv run python engine/firebird_merge.py --customer ninamaju --apply
       `uv run python engine/firebird_merge.py selftest` runs the offline check.
"""

import argparse
import collections
import datetime as dt

import pyarrow as pa
import pyarrow.compute as pc

import customer
import erp_sync as es

SETTINGS = dict(es.SETTINGS, apply=False)  # same storage_account / container / base_path as erp_sync.py

# Firebird folder -> erp_raw table. Skipped on purpose (see end of run): GL_CB/GL_CBDTL (paymentvoucher and
# receiptvoucher both hold PV and OR rows, so no clean split), *_KNOCKOFF (API rows are joined/derived),
# stock items (not in erp_raw yet), and system/log tables (AUDIT*, SY_*, GST_*, ST_TR*, T_01_*...).
# "name only": the erp_raw target is empty, so no key can confirm it. Checked by sampling rows instead (2026-12-11):
# docno prefixes QT/PQ/SD/CT and supplier/customer code formats fit. The rest of that group is empty in Firebird too.
MAP = {
    # confirmed: keys found in both
    "GL_ACC": "account", "AGENT": "agent", "AREA": "area", "ST_BATCH": "batch",
    "COMPANYCATEGORY": "companycategory", "CURRENCY": "currency", "SHIPPER": "shipper", "TAX": "tax",
    "TERMS": "terms", "PMMETHOD": "pmmethod", "PROJECT": "project", "ST_LOCATION": "location",
    "ST_PRICETAG": "pricetag", "ST_CATEGORY": "stockcategory", "ST_GROUP": "stockgroup",
    "AR_CUSTOMER": "customer", "AR_CUSTOMERBRANCH": "customer_sdsbranch",
    "AR_CUSTOMERCRCTRL": "customer_sdscreditcontrol",
    "AR_IV": "customerinvoice", "AR_IVDTL": "customerinvoice_sdsdocdetail",
    "AR_CN": "customercreditnote", "AR_CNDTL": "customercreditnote_sdsdocdetail",
    "AR_DN": "customerdebitnote", "AR_DNDTL": "customerdebitnote_sdsdocdetail",
    "AR_PM": "customerpayment", "AR_CF": "customerrefund",
    "SL_SO": "salesorder", "SL_SODTL": "salesorder_sdsdocdetail",
    "SL_DO": "deliveryorder", "SL_DODTL": "deliveryorder_sdsdocdetail",
    "SL_IV": "salesinvoice", "SL_IVDTL": "salesinvoice_sdsdocdetail",
    "SL_CS": "cashsales", "SL_CSDTL": "cashsales_sdsdocdetail",
    "SL_CN": "salescreditnote", "SL_CNDTL": "salescreditnote_sdsdocdetail",
    "SL_DN": "salesdebitnote", "SL_DNDTL": "salesdebitnote_sdsdocdetail",
    "SL_CC": "salescancellednote", "SL_CCDTL": "salescancellednote_sdsdocdetail",
    "PH_PO": "purchaseorder", "PH_PODTL": "purchaseorder_sdsdocdetail",
    "PH_GR": "goodsreceived", "PH_GRDTL": "goodsreceived_sdsdocdetail",
    "PH_PI": "purchaseinvoice", "PH_PIDTL": "purchaseinvoice_sdsdocdetail",
    "PH_SC": "purchasereturned", "PH_SCDTL": "purchasereturned_sdsdocdetail",
    "PH_PC": "purchasecancellednote", "PH_PCDTL": "purchasecancellednote_sdsdocdetail",
    "GL_JE": "journalentry", "GL_JEDTL": "journalentry_sdsdocdetail",
    "ST_AS": "assembly", "ST_ASDTL": "assembly_sdsdocdetail",
    "ST_DS": "disassembly", "ST_DSDTL": "disassembly_sdsdocdetail",
    "ST_AJ": "stockadjustment", "ST_AJDTL": "stockadjustment_sdsdocdetail",
    "ST_IS": "stockissue", "ST_ISDTL": "stockissue_sdsdocdetail",
    # name only (erp_raw target is empty; see above)
    "SL_QT": "salesquotation", "SL_QTDTL": "salesquotation_sdsdocdetail",
    "SL_ED": "extradeliveryorder", "SL_EDDTL": "extradeliveryorder_sdsdocdetail",
    "PH_PQ": "purchaserequest", "PH_PQDTL": "purchaserequest_sdsdocdetail",
    "PH_EG": "extragoodsreceived", "PH_EGDTL": "extragoodsreceived_sdsdocdetail",
    "PH_CP": "cashpurchase", "PH_CPDTL": "cashpurchase_sdsdocdetail",
    "PH_SD": "purchasedebitnote", "PH_SDDTL": "purchasedebitnote_sdsdocdetail",
    "PD_JO": "joborder", "PD_JODTL": "joborder_sdsdocdetail",
    "GL_BA": "bankadjustment", "GL_BADTL": "bankadjustment_sdsdocdetail",
    "AR_DP": "customerdeposit", "AR_CT": "customercontra",
    "FA_DI": "assetdisposal", "FA_GROUP": "assetgroup", "FA_ITEM": "assetitem", "SL_PT": "memberpoint",
    "ST_ITEM_TPL": "itemtemplate", "ST_ITEM_TPLDTL": "itemtemplate_sdsitemtpldtl",
    "TARIFF": "tariff", "WHTAX": "whtax", "CURRENCYRATE": "currency_sdscurrencyrate",
    "AR_CUSTOMERBANKACC": "customer_sdsbankacc", "AR_CUSTOMERTARIFF": "customer_sdstariff",
    "AP_SUPPLIER": "supplier", "AP_SUPPLIERBANKACC": "supplier_sdsbankacc",
    "AP_SUPPLIERBRANCH": "supplier_sdsbranch", "AP_SUPPLIERCRCTRL": "supplier_sdscreditcontrol",
    "AP_SUPPLIERTARIFF": "supplier_sdstariff",
}


def read_folder(storage, cfg, folder):
    """All parts of one Firebird table as one Arrow table with lower-case column names."""
    paths = storage.list(f"{cfg['base_path']}/firebird/parts/{folder}/")  # trailing "/": SL_SO must not match SL_SODTL
    t = pa.concat_tables([es.read_parquet(storage, p) for p in paths], promote_options="default")
    t = t.rename_columns([c.lower() for c in t.column_names])
    for i, f in enumerate(t.schema):  # text BLOBs arrive as bytes; the API gives strings. cast() would fail on bad bytes
        if pa.types.is_binary(f.type) or pa.types.is_large_binary(f.type):
            vals = [None if v is None else v.decode("utf-8", "replace") for v in t[i].to_pylist()]
            t = t.set_column(i, f.name, pa.array(vals, pa.string()))
    return t


def to_target(fb, schema):
    """Cast Firebird columns to erp_raw's types. The API sends some timestamps as text ('2025-11-02T01:16:28.000Z')."""
    for i, f in enumerate(fb.schema):
        if f.name in schema.names and pa.types.is_timestamp(f.type) and pa.types.is_string(schema.field(f.name).type):
            fb = fb.set_column(i, f.name, pc.binary_join_element_wise(pc.strftime(fb[i].cast(pa.timestamp("s"), safe=False), format="%Y-%m-%dT%H:%M:%S"), ".000Z", ""))  # shortcut: ms always .000, as in the API data seen
    return es.align(fb, schema)


def drift(target, fb, key):
    """{column: rows that differ} on keys present in both, after casting to erp_raw's types. Informational."""
    fb = fb.filter(pc.is_in(fb[key], value_set=target[key].combine_chunks().cast(fb[key].type)))
    a = to_target(fb, target.schema).sort_by(key)
    b = target.filter(pc.is_in(target[key], value_set=a[key].combine_chunks())).sort_by(key)
    if not a.num_rows or a.num_rows != b.num_rows:
        return {}

    def same(c):
        x, y = a[c], b[c]
        return pc.or_(pc.fill_null(pc.equal(x, y), False), pc.and_(pc.is_null(x), pc.is_null(y)))

    bad = {c: a.num_rows - pc.sum(same(c)).as_py() for c in target.column_names if not c.startswith("_")}
    return {c: n for c, n in bad.items() if n}


def merge_table(storage, path, fb, key, now, apply, parent=None, new_parents=()):
    """Insert-only merge of Firebird rows `fb` into the erp_raw file at `path`. Returns a dict for the report.

    Header (parent=None): rows whose `key` is not in the file.
    Line table (parent=<fb column holding the header key>): rows of `new_parents` that have no lines in the file yet.
    """
    target = es.read_parquet(storage, path)
    extra = set(fb.column_names) - set(target.column_names)
    if len(extra) > 0.25 * len(fb.column_names):
        raise ValueError(f"columns do not match this table (Firebird-only: {sorted(extra)}); wrong pairing?")
    col, have = (parent, target["_parent_key"]) if parent else (key, target[key])
    typ = fb[col].type
    keep = pc.invert(pc.is_in(fb[col], value_set=have.combine_chunks().cast(typ)))
    if parent:
        keep = pc.and_(keep, pc.is_in(fb[col], value_set=pa.array(list(new_parents), type=typ)))
    new = fb.filter(keep)
    dropped = sorted(set(new.column_names) - set(target.column_names))
    if parent:
        new = new.append_column("_parent_key", new[parent])
    new = new.append_column("_synced_at", pa.array([now] * new.num_rows, pa.timestamp("us", tz="UTC")))
    new = to_target(new, target.schema)  # missing columns (API-only, _row_hash) become NULL
    uniq = key if not parent else ("dtlkey" if "dtlkey" in target.column_names else None)
    if uniq:
        assert len(pc.unique(new[uniq])) == new.num_rows, f"{path}: duplicate {uniq} inside the Firebird rows"
        assert not pc.any(pc.is_in(new[uniq], value_set=target[uniq].combine_chunks())).as_py(), f"{path}: {uniq} already in file"
    out = pa.concat_tables([target, new]).sort_by(
        [("_parent_key" if parent else key, "ascending")] + ([("dtlkey", "ascending")] if parent and uniq else [])
    )
    assert out.num_rows == target.num_rows + new.num_rows
    if apply and new.num_rows:
        d, f = path.rsplit("/", 1)  # the container has no soft delete or versioning, so keep the old file
        storage.write(f"{d}/_backup/{now:%Y%m%dT%H%M%S}/{f}", storage.read(path))
        es.write_parquet(storage, path, out)
    return {"existing": target.num_rows, "added": new.num_rows, "dropped_cols": dropped,
            "drift": {} if parent else drift(target, fb, key)}


def header_state(storage, hpath, fb_head, key):
    """(header keys that may get Firebird lines, whether any key is shared with Firebird).

    Those keys are the ones new from Firebird plus the ones inserted by an earlier run (NULL _row_hash). The second
    group is what repairs a run where a line table failed or did not exist yet: the header was written, the lines
    were not, and the header is no longer "new" next time.
    """
    h = es.read_parquet(storage, hpath, columns=[key, "_row_hash"])
    typ = fb_head[key].type  # API keys can be text, Firebird's ints
    have = h[key].combine_chunks().cast(typ)
    known = pc.is_in(fb_head[key], value_set=have)
    mine = h.filter(pc.is_null(h["_row_hash"]))[key].combine_chunks().cast(typ)
    parents = set(fb_head.filter(pc.invert(known))[key].to_pylist()) | set(mine.to_pylist())
    return parents, not len(have) or pc.any(known).as_py()


def main(cfg=SETTINGS):
    storage = es.azure_storage(cfg)
    catalog, now = es.load_catalog(), dt.datetime.now(dt.UTC)
    print(f"{'APPLY' if cfg['apply'] else 'DRY RUN (nothing written)'}: {storage.where}/{cfg['base_path']}\n")
    role = {}  # erp_raw table -> (ERP endpoint, key column of the header)
    for e, m in catalog.items():
        role[m["table"]] = (e, m["key"])
        for cs in m["children"].values():
            role[cs["table"]] = (e, m["key"])
    by_ep = collections.defaultdict(dict)  # endpoint -> {table: firebird folder}
    for folder, table in MAP.items():
        if table in role:
            by_ep[role[table][0]][table] = folder
        else:
            print(f"?? {folder}: '{table}' is not in erp_catalog.json, skipped")
    seen = {f for t in by_ep.values() for f in t.values()}
    for e, tabs in sorted(by_ep.items()):
        head, key = catalog[e]["table"], catalog[e]["key"]
        if head not in tabs:
            print(f"-- {e}: header table not mapped, line tables skipped")
            continue
        try:
            lock = es.take_lock(storage, cfg, e) if cfg["apply"] else None
        except es.ErpApiError as ex:
            print(f"-- {e}: SKIPPED. {ex}")
            continue
        try:
            fb_head = read_folder(storage, cfg, tabs[head])
            hpath = f"{cfg['base_path']}/{head}.parquet"
            if not storage.exists(hpath):
                print(f"-- {e}: erp_raw/{head}.parquet does not exist yet (run erp_sync first), skipped")
                continue
            new_keys, shared = header_state(storage, hpath, fb_head, key)
            if not shared:
                print(f"!! {e}: no key in common with {tabs[head]}; the pairing looks wrong, skipped")
                continue
            for table in [t for t in tabs if t != head] + [head]:  # lines first, header last
                folder = tabs[table]
                path = f"{cfg['base_path']}/{table}.parquet"
                try:
                    if table == head:
                        r = merge_table(storage, path, fb_head, key, now, cfg["apply"])
                    elif storage.exists(path):
                        r = merge_table(storage, path, read_folder(storage, cfg, folder), "dtlkey", now,
                                        cfg["apply"], parent=key, new_parents=new_keys)
                    else:
                        print(f"   {folder} -> {table}: erp_raw file does not exist yet, skipped")
                        continue
                    print(f"   {folder} -> {table}: {r['existing']:,} in erp_raw, +{r['added']:,} from Firebird"
                          + (f" | Firebird-only columns dropped: {r['dropped_cols']}" if r["dropped_cols"] else "")
                          + (f" | differs on overlapping keys: {r['drift']}" if r["drift"] else ""))
                except Exception as ex:  # noqa: BLE001 - one bad table must not stop the rest
                    print(f"   {folder} -> {table}: FAILED {type(ex).__name__}: {str(ex)[:300]}")
        finally:
            if lock:
                es.release_lock(storage, lock)
    left = sorted({p.split("/")[-2] for p in storage.list(f"{cfg['base_path']}/firebird/parts")} - seen)
    print(f"\nNot merged ({len(left)} folders, no MAP entry): " + ", ".join(f for f in left if not f.startswith("T_01_")))


def _selftest():
    import tempfile

    st, now = es.LocalStorage(tempfile.mkdtemp()), dt.datetime.now(dt.UTC)
    ts = lambda v: pa.array([now] * len(v), pa.timestamp("us", tz="UTC"))  # noqa: E731
    i64 = lambda v: pa.array(v, pa.int64())  # noqa: E731
    es.write_parquet(st, "b/h.parquet", pa.table({"dockey": i64([1]), "docno": ["A"], "_row_hash": ["h"], "_synced_at": ts([1])}))
    es.write_parquet(st, "b/d.parquet", pa.table({"dtlkey": i64([10]), "dockey": i64([1]), "_parent_key": i64([1]), "_synced_at": ts([1])}))
    fh = pa.table({"dockey": pa.array([1, 2], pa.int32()), "docno": ["A-firebird", "B"]})
    fd = pa.table({"dtlkey": pa.array([10, 11, 12], pa.int32()), "dockey": pa.array([1, 2, 2], pa.int32())})
    for _ in range(2):  # second run must add nothing
        new = set(fh["dockey"].to_pylist()) - set(es.read_parquet(st, "b/h.parquet")["dockey"].to_pylist())
        merge_table(st, "b/d.parquet", fd, "dtlkey", now, True, parent="dockey", new_parents=new)
        merge_table(st, "b/h.parquet", fh, "dockey", now, True)
    h = es.read_parquet(st, "b/h.parquet").to_pylist()
    assert [(r["dockey"], r["docno"], r["_row_hash"]) for r in h] == [(1, "A", "h"), (2, "B", None)], h  # API row kept, new row NULL hash
    assert sorted(es.read_parquet(st, "b/d.parquet")["dtlkey"].to_pylist()) == [10, 11, 12]
    assert any("/_backup/" in p for p in st.list("")), "old file was not backed up before overwrite"
    # a line table that failed on an earlier run: header 2 is in the file (NULL hash), its lines are not
    es.write_parquet(st, "b/d.parquet", pa.table({"dtlkey": i64([10]), "dockey": i64([1]), "_parent_key": i64([1]), "_synced_at": ts([1])}))
    parents, shared = header_state(st, "b/h.parquet", fh, "dockey")
    assert parents == {2} and shared, parents  # API-owned header 1 is never a candidate
    merge_table(st, "b/d.parquet", fd, "dtlkey", now, True, parent="dockey", new_parents=parents)
    assert sorted(es.read_parquet(st, "b/d.parquet")["dtlkey"].to_pylist()) == [10, 11, 12]
    ft = pa.table({"k": pa.array([1], pa.int32()), "eiv": pa.array([dt.datetime(2025, 11, 2, 1, 16, 28)], pa.timestamp("us"))})
    tt = to_target(ft, pa.schema([("k", pa.string()), ("eiv", pa.string())]))
    assert tt.to_pylist() == [{"k": "1", "eiv": "2025-11-02T01:16:28.000Z"}], tt.to_pylist()  # text key + API's timestamp format
    print("selftest OK")


def cli(argv=None):
    """Command line -> (run the selftest?, settings for main())."""
    p = argparse.ArgumentParser(description="Firebird parts -> erp_raw tables. Dry run unless --apply is given.",
                                allow_abbrev=False)
    p.add_argument("command", nargs="?", choices=["selftest"], help="run the offline check")
    p.add_argument("--customer", default=customer.DEFAULT, help="folder name under customers/ (default: %(default)s)")
    p.add_argument("--apply", action="store_true", help="write to Azure (without it nothing is written)")
    a = p.parse_args(argv)
    return a.command == "selftest", dict(SETTINGS, **customer.sync_settings(a.customer), apply=a.apply)


if __name__ == "__main__":
    selftest, cfg = cli()
    _selftest() if selftest else main(cfg)
