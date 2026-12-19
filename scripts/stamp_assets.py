#!/usr/bin/env python3
"""Append ?v=<version> to every local asset reference in *.html.

Run from the build dir copy BEFORE tarring for deploy:
    python3 scripts/stamp_assets.py . <version>

Durable cache-busting: HTML ships with no-cache (see .htaccess), so a deploy
that bumps <version> forces every JS/CSS consumer to fetch fresh assets,
regardless of the 1-year immutable policy on JS/CSS.
"""
import re
import sys
import pathlib

LOCAL_PREFIX = re.compile(r"^(custom|css|leaflet|leaflet-sidebar-v2-master|Lightpick-master|spin|chartjs)/")
ATTR = re.compile(r'((?:src|href)=")([^"]+)"')


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: stamp_assets.py <dir> <version>")
        return 2
    root, ver = pathlib.Path(sys.argv[1]), sys.argv[2]
    changed = 0
    for html in root.glob("*.html"):
        text = html.read_text()

        def sub(m):
            nonlocal changed
            url = m.group(2)
            if url.startswith(("http", "//", "#", "data:")):
                return m.group(0)
            base = url.split("?", 1)[0]
            if not LOCAL_PREFIX.match(base):
                return m.group(0)
            changed += 1
            return f'{m.group(1)}{base}?v={ver}"'

        html.write_text(ATTR.sub(sub, text))
    print(f"stamped {changed} asset refs with v={ver}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
