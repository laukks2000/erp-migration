"""Web form for erp_sync.py and databricks_load.py settings. Runs on your Mac (it needs your Keychain and `az login`).

Run:   uv run python engine/app.py      then open http://127.0.0.1:8765
"""

import json
import re
import signal
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import databricks_load as dl
import erp_sync as es

HERE = Path(__file__).parent
ALL_MODULES = es.load_catalog()
CATALOG = {k: v["kind"] for k, v in ALL_MODULES.items() if v["kind"] != "report"}
JOBS = {"erp_sync": es, "databricks": dl}
NAME = re.compile(r"\w+")  # catalog/schema go into SQL text: letters, digits, underscore only
DATE = re.compile(r"(\d{4}-\d{2}-\d{2}|yesterday|auto)?")
RUN = {"proc": None, "log": [], "done": threading.Event(), "code": None}  # one run at a time
RUN["done"].set()
LIMITS = {"max_workers": (1, 10), "delete_guard_pct": (1, 100)}  # the ERP allows 26 connections, shared with staff; guard 0 = no guard
HOST = re.compile(r"[\w.-]+\.azuredatabricks\.net")  # the token is sent to this host: never anything else


def running():
    """True until the run has exited AND its last output line is in the log."""
    return not RUN["done"].is_set()
LOCK = threading.Lock()


def clean(job, raw):
    """Keep only the job's known keys, coerced to the type of the default; anything else is a 400."""
    if job not in JOBS:
        raise ValueError("unknown job")
    mod, cfg = JOBS[job], {}
    for k, default in mod.SETTINGS.items():
        v = raw.get(k, default)
        if isinstance(default, bool):
            v = v is True
        elif isinstance(default, int):
            v = int(v)
            lo, hi = LIMITS.get(k, (0, 10**9))
            if not lo <= v <= hi:
                raise ValueError(f"{k} must be {lo} to {hi}")
        else:
            v = str(v).strip()
        if k in ("date_from", "date_to", "history_start") and not DATE.fullmatch(v):
            raise ValueError(f"{k}: use YYYY-MM-DD, yesterday or blank")
        cfg[k] = v
    if job == "erp_sync":
        if cfg["mode"] not in ("check", "sync"):
            raise ValueError("mode must be check or sync")
        if cfg["mode"] == "sync" and not cfg["modules"]:
            raise ValueError("pick at least one table")
        if cfg["push_databricks"]:
            cfg.update(conn(raw))
        return cfg
    cfg.update(conn(raw))
    if not cfg["source"].startswith("abfss://"):
        raise ValueError("source must start with abfss://")
    wanted = str(raw.get("modules", "ALL")).strip()  # the page picks ERP modules; the files are the header + its line tables
    mods = [] if wanted.upper() == "ALL" else [m.strip().lower() for m in wanted.split(",") if m.strip()]
    if wanted.upper() != "ALL" and not mods:
        raise ValueError("pick at least one table")
    unknown = [m for m in mods if m not in CATALOG]
    if unknown:
        raise ValueError(f"unknown tables: {unknown}")
    cfg["only"] = ",".join(t for m in mods for t in [ALL_MODULES[m]["table"], *(f'{ALL_MODULES[m]["table"]}_{c}' for c in ALL_MODULES[m]["children"])])
    return cfg


def conn(raw):
    """Databricks catalog, schema and host from the form. They go into SQL text and the token goes to the host: check them."""
    out = {k: str(raw.get(k, dl.SETTINGS[k])).strip() for k in ("catalog", "schema", "host")}
    for k in ("catalog", "schema"):
        if not NAME.fullmatch(out[k]):
            raise ValueError(f"{k}: letters, digits and _ only")
    if not HOST.fullmatch(out["host"]):
        raise ValueError("host must look like adb-123.8.azuredatabricks.net")
    return out


def start(job, cfg):
    # Stop = SIGINT. The job's own `finally` blocks run (erp_sync releases its Azure lock), then we leave at once:
    # without os._exit Python waits for the busy worker threads and Stop would look dead for minutes.
    code = (f"import os,signal,sys,json,{JOBS[job].__name__} as m\n"
            "signal.signal(signal.SIGINT, signal.default_int_handler)\n"  # a launcher in the background hands us SIGINT ignored
            "try: m.main({**m.SETTINGS, **json.loads(sys.argv[1])})\n"
            "except KeyboardInterrupt: print('\\nStopped.', flush=True); os._exit(130)")
    p = subprocess.Popen(
        [sys.executable, "-u", "-c", code, json.dumps(cfg)],
        cwd=HERE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    done = threading.Event()
    RUN.update(proc=p, log=[], done=done, code=None)

    def pump():
        for line in p.stdout:
            RUN["log"].append(line)
        RUN["code"] = p.wait()
        RUN["log"].append(f"\n[finished, exit code {RUN['code']}]\n")
        done.set()

    threading.Thread(target=pump, daemon=True).start()


def quit_app(server):
    p = RUN["proc"]
    if p and p.poll() is None:  # stop the run the safe way first, so its Azure lock is released
        p.send_signal(signal.SIGINT)
        try:
            p.wait(30)
        except subprocess.TimeoutExpired:
            p.kill()  # shortcut: lock stays until erp_sync's stale-lock timeout; chunks resume next run
    server.shutdown()


class H(BaseHTTPRequestHandler):
    def send(self, body, ctype="application/json", code=200):
        b = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")  # the page is edited often: never show an old copy
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path == "/":
            self.send((HERE / "app.html").read_bytes(), "text/html; charset=utf-8")
        elif self.path == "/api/config":
            self.send({"settings": es.SETTINGS, "dbx": dl.SETTINGS, "modules": CATALOG, "today": es.parse_day("today").isoformat()})
        elif self.path.startswith("/api/log"):
            n = self.path.partition("from=")[2]
            n = int(n) if n.isdigit() else 0
            busy, log = running(), RUN["log"]  # read "running" first: if it is False the log is complete
            self.send({"lines": log[n:], "next": len(log), "running": busy, "code": None if busy else RUN["code"]})
        else:
            self.send({}, code=404)

    def do_POST(self):
        # a web page on another site could POST here: refuse anything not sent by our own page
        if self.headers.get("Origin") not in (None, f"http://127.0.0.1:{self.server.server_port}"):
            return self.send({"error": "bad origin"}, code=403)
        with LOCK:
            p = RUN["proc"]
            busy = running()
            if self.path == "/api/stop":
                if busy and p.poll() is None:
                    p.send_signal(signal.SIGINT)  # not kill: lets erp_sync release its Azure lock
                    t = threading.Timer(20, lambda: p.poll() is None and p.kill())
                    t.daemon = True  # a normal thread would keep the app alive up to 20 s after Quit
                    t.start()  # shortcut: stuck in a network call, kill it; the Azure lock then stays until its 24 h timeout
                return self.send({"ok": True})
            if self.path == "/api/quit":
                self.send({"ok": True})
                threading.Thread(target=quit_app, args=(self.server,), daemon=True).start()
                return
            if self.path != "/api/run":
                return self.send({}, code=404)
            if busy:
                return self.send({"error": "a run is already going"}, code=409)
            try:
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                raw = json.loads(body)
                job = raw.get("job", "erp_sync")
                start(job, clean(job, raw))
            except (ValueError, TypeError, KeyError) as e:
                return self.send({"error": str(e)}, code=400)
            self.send({"ok": True})

    def log_message(self, *a):
        pass


def _stop_test():
    """Stop must end a job whose worker threads are busy, fast, with exit code 130 (it broke twice before this test)."""
    import os, tempfile, time, types
    d = tempfile.mkdtemp()
    Path(d, "stopjob.py").write_text(
        "import time\nfrom concurrent.futures import ThreadPoolExecutor\nSETTINGS = {}\n"
        "def main(cfg):\n    print('ready', flush=True)\n"
        "    list(ThreadPoolExecutor(2).map(lambda i: time.sleep(30), range(4)))\n")
    sys.path.insert(0, d)
    os.environ["PYTHONPATH"] = d  # the job runs in a child process
    import stopjob
    JOBS["stopjob"] = stopjob
    start("stopjob", {})
    t = time.time()
    while not any("ready" in l for l in RUN["log"]) and time.time() - t < 15:
        time.sleep(0.1)
    RUN["proc"].send_signal(signal.SIGINT)
    stopped = RUN["done"].wait(5)
    RUN["proc"].kill()  # a failed test must not leave the 30 s job behind
    assert stopped and RUN["code"] == 130, ("Stop did not end the job", RUN["code"], RUN["log"][-3:])
    del JOBS["stopjob"]


def _selftest():
    ok = lambda job, raw: clean(job, raw)
    def bad(job, raw):
        try:
            clean(job, raw)
        except ValueError:
            return True
        return False
    assert bad("databricks", {"modules": "customer", "catalog": "a; DROP TABLE x"})
    assert bad("databricks", {"modules": "customer", "host": "evil.example.com"})
    assert bad("databricks", {"modules": "customer", "source": "https://x"})
    assert bad("databricks", {"modules": "nope"}) and bad("databricks", {"modules": " , "}) and bad("nope", {})
    assert bad("erp_sync", {"mode": "sync", "modules": " "}) and not bad("erp_sync", {"mode": "check", "modules": ""})
    assert bad("erp_sync", {"mode": "sync", "modules": "customer", "push_databricks": True, "host": "evil.example.com"})
    assert ok("erp_sync", {"mode": "sync", "modules": "customer", "push_databricks": True})["catalog"] == dl.SETTINGS["catalog"]
    assert "catalog" not in ok("erp_sync", {"mode": "sync", "modules": "customer", "push_databricks": False, "host": "evil.example.com"})  # not pushing: host unused
    assert bad("erp_sync", {"mode": "x"}) and bad("erp_sync", {"max_workers": -1}) and bad("erp_sync", {"max_workers": 0}) and bad("erp_sync", {"max_workers": 500}) and bad("erp_sync", {"delete_guard_pct": 0}) and bad("erp_sync", {"date_from": "bad"})
    assert ok("databricks", {"modules": "salesorder"})["only"] == "salesorder,salesorder_sdsdocdetail"
    assert ok("databricks", {"modules": "ALL"})["only"] == ""
    assert not running()  # nothing started yet
    _stop_test()
    print("selftest OK")


if __name__ == "__main__":
    if sys.argv[1:] == ["selftest"]:
        sys.exit(_selftest())
    print("Open http://127.0.0.1:8765  (Ctrl+C to quit)")
    ThreadingHTTPServer(("127.0.0.1", 8765), H).serve_forever()
    