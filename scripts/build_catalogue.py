#!/usr/bin/env python3
"""Build the MCP search asset from the matching OpenISD UI driver bundle."""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT.parent / "openisd" / "packages" / "ui" / "public"
INDEX = SOURCE / "drivers-index.json"
OUTPUT = ROOT / "public" / "catalogue.json"
MANIFEST = ROOT / "public" / "catalogue-manifest.json"
DETAILS = ROOT / "public" / "device-specs"
SPEC_FIELDS = (
    "Fs_hz", "Qts", "Qes", "Qms", "Vas_m3", "Sd_m2", "Xmax_m", "Xmax_convention",
    "Vd_m3", "Re_ohm", "Pe_W", "Znom_ohm", "Le_H", "BL_Tm", "Mms_kg", "Cms_m_per_N",
)
PR_FINDER_FIELDS = (
    "Fs_hz", "Qms", "Vas_m3", "Sd_m2", "Mms_kg", "Cms_m_per_N", "Rms_kg_per_s",
    "Xmax_m", "Xmax_convention", "Xlim_m", "Xlim_convention",
)
INDEX_FIELDS = (
    "uuid", "path", "name", "dq", "discontinued", "datasheet", "productPage",
    "listingPage", "chips", "canonical", "freq_low_hz", "freq_high_hz",
    "sizeFromSd_in", "nominalSize_cm",
)


def record_for(source: Path, row: dict) -> dict:
    rel = Path(row["path"])
    if rel.is_absolute() or ".." in rel.parts:
        raise ValueError(f"unsafe driver path in index: {rel}")
    record = json.loads((source / "drivers" / (rel.as_posix() + ".json")).read_text(encoding="utf-8"))
    if record.get("uuid", {}).get("value") != row["uuid"] or str(UUID(row["uuid"])) != row["uuid"]:
        raise ValueError(f"invalid or mismatched catalogue ID: {rel}")
    return record


def device_specs(record: dict, section: str) -> dict:
    fields = ("uuid", "brand", "manufacturer", "model", "sku", "schemaVersion", "driver_type", "nominal_size_cm", "autoCalculate")
    source_links = record["data_sources"]["value"]
    return {
        **{field: record[field] for field in fields if field in record},
        "data_sources": {"value": {key: value for key, value in source_links.items()
                                    if isinstance(value, str) and urlsplit(value).scheme in ("http", "https")}},
        "specs": {section: record["specs"][section]},
    }


def build(source: Path = SOURCE) -> tuple[bytes, dict[str, object], dict[str, dict]]:
    index_path = source / "drivers-index.json"
    rows = json.loads(index_path.read_text(encoding="utf-8"))
    records: list[dict[str, object]] = []
    shards: dict[str, dict] = {}
    for row in rows:
        record = record_for(source, row)
        shards.setdefault(row["uuid"][:2], {})[row["uuid"]] = device_specs(record, "woofer")
        woofer = record.get("specs", {}).get("woofer", {})
        specs: dict[str, dict[str, object]] = {}
        for name in SPEC_FIELDS:
            value = woofer.get(name)
            if not isinstance(value, dict):
                continue
            state = value.get("state")
            if state not in ("E", "C"):
                continue
            item: dict[str, object] = {"state": state}
            if isinstance(value.get("value"), (int, float)):
                item["value"] = value["value"]
            if isinstance(value.get("precision"), (int, float)):
                item["precision"] = value["precision"]
            if name == "Xmax_convention" and isinstance(value.get("value"), str):
                item["value"] = value["value"]
            specs[name] = item
        out = {key: row.get(key) for key in INDEX_FIELDS}
        out["specs"] = specs
        out["manufacturer"] = record.get("manufacturer", {}).get("value")
        out["model"] = record.get("model", {}).get("value")
        records.append(out)
    radiators = json.loads((source / "passive-radiators-index.json").read_text(encoding="utf-8"))
    finder_specs = {}
    for row in radiators:
        record = record_for(source, row)
        shards.setdefault(row["uuid"][:2], {})[row["uuid"]] = device_specs(record, "passive-radiator")
        specs = record["specs"]["passive-radiator"]
        finder_specs[row["uuid"]] = {
            field: {key: specs[field][key] for key in ("state", "value") if key in specs[field]}
            if field in specs else None
            for field in PR_FINDER_FIELDS
        }
    payload = json.dumps(records, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    manifest = {
        "driverCount": len(records),
        "passiveRadiatorCount": len(radiators),
        "passiveRadiators": [{key: value for key, value in row.items() if key != "path"} for row in radiators],
        "passiveRadiatorFinderSpecs": finder_specs,
        "source": "OpenISD bundled driver catalogue",
        "indexSha256": hashlib.sha256(index_path.read_bytes()).hexdigest(),
        "catalogueSha256": hashlib.sha256(payload).hexdigest(),
    }
    return payload, manifest, shards


def main() -> int:
    try:
        payload, manifest, shards = build()
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        DETAILS.mkdir(parents=True, exist_ok=True)
        for prefix, records in shards.items():
            text = json.dumps(records, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            (DETAILS / f"{prefix}.json").write_text(text, encoding="utf-8")
        OUTPUT.write_bytes(payload)
        MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    except (OSError, ValueError, KeyError, json.JSONDecodeError) as exc:
        print(f"catalogue build failed: {exc}", file=sys.stderr)
        return 1
    print(f"wrote {manifest['driverCount']} drivers ({len(payload)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
