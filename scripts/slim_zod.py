#!/usr/bin/env python3
"""Copy the installed zod package to .build/zod without its language packs.

The server only ever reports input errors in English, which zod's core loads directly. The index of all
47 language packs is otherwise bundled whole, in every copy of the package a dependency brings.
Usage: slim_zod.py [project folder]  (default: the folder above this script)
"""
import shutil
import sys
from pathlib import Path

root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
source = root / "node_modules" / "zod"
target = root / ".build" / "zod"
if target.exists():
    shutil.rmtree(target)
shutil.copytree(source, target, ignore=shutil.ignore_patterns("src", "*.cjs", "*.d.cts", "*.map"))
for index in target.glob("v4/locales/index.js"):
    index.write_text('export { default as en } from "./en.js";\n')
print(f"zod without language packs: {target}")
