"""Per-customer values from customers/<name>/customer.json. Standard library only: databricks_load.py also runs on Databricks."""

import json
import os
import re
import sys

DEFAULT = "ninamaju"
SYNC_KEYS = ("storage_account", "container", "base_path", "keychain_service", "api_host", "api_region", "api_service")


def load(name=DEFAULT):
    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.join(os.path.dirname(here), "customers")
    # shortcut: a flat upload to Databricks has no customers/ folder, so customer.json sits next to this file and `name` is
    # not checked against it; make this explicit when a cloud job loads more than one customer
    path = os.path.join(root, name, "customer.json") if os.path.isdir(root) else os.path.join(here, "customer.json")
    if not re.fullmatch(r"\w+", name) or not os.path.isfile(path):
        sys.exit(f"No config for customer '{name}' (looked for {path}).")
    with open(path) as f:
        return json.load(f)


def sync_settings(name=DEFAULT):
    """The values erp_sync.py and firebird_merge.py take into their SETTINGS."""
    c = load(name)
    return {k: c[k] for k in SYNC_KEYS}


def databricks_settings(name=DEFAULT):
    """The values databricks_load.py takes into its SETTINGS."""
    c = load(name)
    return {"source": f"abfss://{c['container']}@{c['storage_account']}.dfs.core.windows.net/{c['base_path']}", **c["databricks"]}
