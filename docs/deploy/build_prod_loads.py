#!/usr/bin/env python3
"""Rebuild the costing load files with production record Ids.

The files in docs/costing/load carry sandbox Ids. This script matches each row to a
production record by ProductCode (Product2) or Name (mfg__c) and writes load files
that contain only the Id and the fields being loaded, ready for the Salesforce CLI.

Usage:
  python3 build_prod_loads.py --print-queries
  python3 build_prod_loads.py --products prod_products.csv \
      --manufacturers prod_manufacturers.csv --out out/

Exit status is 1 when any row cannot be matched to exactly one production record;
nothing is written in that case unless --allow-missing is given, and then the
unmatched rows are left out and listed.
"""
import argparse
import csv
import re
import sys
from pathlib import Path

LOAD_DIR = Path(__file__).resolve().parent.parent / "costing" / "load"
MFG_PLACEHOLDER = re.compile(r"^<(?P<name>.+) mfg__c Id>$")
SF_ID = re.compile(r"^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$")

PRODUCT_FILES = {
    "blank_fob.csv": ["Blank_FOB__c"],
    "decoration_costs.csv": ["Main_Decoration_Cost__c", "Additional_Location_Cost__c"],
}
CHARGE_FIELDS = ["Duty_Rate__c", "MPF_Rate__c", "Insurance_Rate__c", "Finance_Rate__c",
                 "Broker_Fee__c", "Freight__c", "WH_HDL__c", "Marketing_Fee__c",
                 "Compliance_Fee__c"]
UPCHARGE_FIELDS = ["Quantity_Lower_Bound__c", "Quantity_Upper_Bound__c",
                   "Upcharge_Type__c", "Value__c"]


def read_csv(path):
    with open(path, newline="", encoding="utf-8-sig") as handle:
        rows = list(csv.DictReader(handle))
    if not rows:
        raise SystemExit(f"{path}: no rows")
    return rows


def write_csv(path, header, rows):
    with open(path, "w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(header)
        writer.writerows(rows)


def require_columns(path, rows, columns):
    missing = [c for c in columns if c not in rows[0]]
    if missing:
        raise SystemExit(f"{path}: missing column(s) {', '.join(missing)}")


def check_number(path, line, field, value):
    if value == "":
        return
    try:
        float(value)
    except ValueError:
        raise SystemExit(f"{path} line {line}: {field} '{value}' is not a number")


def build_index(path, rows, key):
    """Map key -> production Id. Duplicates resolve to the single active record."""
    require_columns(path, rows, ["Id", key])
    grouped = {}
    for row in rows:
        if not SF_ID.match(row["Id"].strip()):
            raise SystemExit(f"{path}: '{row['Id']}' is not a record Id")
        grouped.setdefault(row[key].strip(), []).append(row)
    index, ambiguous = {}, {}
    for value, matches in grouped.items():
        if len(matches) > 1 and "IsActive" in matches[0]:
            active = [m for m in matches if m["IsActive"].strip().lower() == "true"]
            if len(active) == 1:
                matches = active
        if len(matches) == 1:
            index[value] = matches[0]["Id"].strip()
        else:
            ambiguous[value] = [m["Id"].strip() for m in matches]
    return index, ambiguous


def resolve(value, index, ambiguous, label, problems):
    if value in index:
        return index[value]
    if value in ambiguous:
        problems.append(f"{label}: '{value}' matches {len(ambiguous[value])} production "
                        f"records ({', '.join(ambiguous[value])})")
    else:
        near = [k for k in index if k.lower() == value.lower()]
        hint = f" (case differs from '{near[0]}')" if near else ""
        problems.append(f"{label}: '{value}' not found in production{hint}")
    return None


def print_queries():
    codes = set()
    for name in PRODUCT_FILES:
        for row in read_csv(LOAD_DIR / name):
            codes.add(row["ProductCode"].strip())
    names = {row["Name"].strip() for row in read_csv(LOAD_DIR / "manufacturer_charges.csv")}
    for row in read_csv(LOAD_DIR / "manufacturer_upcharges.csv"):
        match = MFG_PLACEHOLDER.match(row["Manufacturer__c"].strip())
        if match:
            names.add(match.group("name"))
    quote = lambda values: ", ".join("'" + v.replace("'", "\\'") + "'" for v in sorted(values))
    print("SELECT Id, ProductCode, IsActive FROM Product2 "
          f"WHERE ProductCode IN ({quote(codes)})")
    print()
    print(f"SELECT Id, Name FROM mfg__c WHERE Name IN ({quote(names)})")


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--print-queries", action="store_true",
                        help="print the SOQL to export production Ids, then exit")
    parser.add_argument("--products", help="production export: Id, ProductCode[, IsActive]")
    parser.add_argument("--manufacturers", help="production export: Id, Name")
    parser.add_argument("--out", help="directory for the production load files")
    parser.add_argument("--allow-missing", action="store_true",
                        help="write the matched rows even when some rows are unmatched")
    args = parser.parse_args()

    if args.print_queries:
        print_queries()
        return 0
    if not (args.products and args.manufacturers and args.out):
        parser.error("--products, --manufacturers and --out are required")

    products, products_ambiguous = build_index(args.products, read_csv(args.products), "ProductCode")
    mfgs, mfgs_ambiguous = build_index(args.manufacturers, read_csv(args.manufacturers), "Name")
    problems, outputs = [], {}

    for name, fields in PRODUCT_FILES.items():
        path = LOAD_DIR / name
        rows = read_csv(path)
        require_columns(path, rows, ["ProductCode"] + fields)
        out_rows = []
        for line, row in enumerate(rows, start=2):
            for field in fields:
                check_number(name, line, field, row[field].strip())
            prod_id = resolve(row["ProductCode"].strip(), products, products_ambiguous,
                              f"{name} line {line}", problems)
            if prod_id:
                out_rows.append([prod_id] + [row[f].strip() for f in fields])
        outputs["prod_" + name] = (["Id"] + fields, out_rows)

    path = LOAD_DIR / "manufacturer_charges.csv"
    rows = read_csv(path)
    require_columns(path, rows, ["Name"] + CHARGE_FIELDS)
    out_rows = []
    for line, row in enumerate(rows, start=2):
        for field in CHARGE_FIELDS:
            check_number(path.name, line, field, row[field].strip())
        mfg_id = resolve(row["Name"].strip(), mfgs, mfgs_ambiguous,
                         f"{path.name} line {line}", problems)
        if mfg_id:
            out_rows.append([mfg_id] + [row[f].strip() for f in CHARGE_FIELDS])
    outputs["prod_manufacturer_charges.csv"] = (["Id"] + CHARGE_FIELDS, out_rows)

    path = LOAD_DIR / "manufacturer_upcharges.csv"
    rows = read_csv(path)
    require_columns(path, rows, ["Manufacturer__c"] + UPCHARGE_FIELDS)
    out_rows = []
    for line, row in enumerate(rows, start=2):
        for field in ("Quantity_Lower_Bound__c", "Quantity_Upper_Bound__c", "Value__c"):
            check_number(path.name, line, field, row[field].strip())
        if row["Upcharge_Type__c"].strip() not in ("Multiplier", "Dollar"):
            raise SystemExit(f"{path.name} line {line}: Upcharge_Type__c must be Multiplier or Dollar")
        raw = row["Manufacturer__c"].strip()
        match = MFG_PLACEHOLDER.match(raw)
        mfg_id = (resolve(match.group("name"), mfgs, mfgs_ambiguous,
                          f"{path.name} line {line}", problems) if match else raw)
        if mfg_id:
            out_rows.append([mfg_id] + [row[f].strip() for f in UPCHARGE_FIELDS])
    outputs["prod_manufacturer_upcharges.csv"] = (["Manufacturer__c"] + UPCHARGE_FIELDS, out_rows)

    for problem in problems:
        print("UNMATCHED " + problem, file=sys.stderr)
    if problems and not args.allow_missing:
        print(f"{len(problems)} row(s) unmatched; nothing written.", file=sys.stderr)
        return 1

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    for name, (header, out_rows) in outputs.items():
        write_csv(out_dir / name, header, out_rows)
        print(f"{out_dir / name}: {len(out_rows)} row(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
