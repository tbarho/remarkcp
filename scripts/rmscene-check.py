"""Reads a .rm page with rmscene and prints block types, unreadable blocks, layers and line counts.

Usage: <venv>/bin/python -I scripts/rmscene-check.py page.rm
"""
import collections
import sys

from rmscene import read_blocks, read_tree
from rmscene import scene_items as si
from rmscene.scene_stream import UnreadableBlock

path = sys.argv[1]
with open(path, "rb") as f:
    blocks = list(read_blocks(f))
counts = collections.Counter(type(b).__name__ for b in blocks)
print("blocks:", len(blocks))
for name, n in sorted(counts.items()):
    print(f"  {name}: {n}")
print("unreadable:", sum(isinstance(b, UnreadableBlock) for b in blocks))
with open(path, "rb") as f:
    tree = read_tree(f)
for item in tree.root.children.values():
    if isinstance(item, si.Group):
        lines = [c for c in item.children.values() if isinstance(c, si.Line)]
        tools = collections.Counter((l.tool.name, l.thickness_scale) for l in lines)
        print(f"layer {item.node_id} label={item.label.value!r} lines={len(lines)} tools={dict(tools)}")
