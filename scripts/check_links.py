#!/usr/bin/env python3
"""Check internal links and #anchors across the site's HTML.

Fails with exit 1 on a relative or root-absolute href/src/action that does not
resolve to a file in the repo, or on a #fragment that does not exist on its target
page. External URLs, mailto:, tel: and data: are ignored. Paths served by a Netlify
function rather than a file are listed in SERVER_ROUTES.

This is the scan that found /api/ and /mcp/ shadowed by redirects and the stale
queue file being public; it runs in CI (.github/workflows/checks.yml).
"""

import os
import re
import sys
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKIP_DIRS = {"dist", "node_modules", ".git"}
# Served at runtime by netlify/functions/a2a.js, not by a file in the repo.
SERVER_ROUTES = {"/a2a", "/a2a/"}
EXTERNAL = ("mailto:", "tel:", "data:", "http://", "https://", "//")
ATTR = re.compile(r'(?:href|src|action)="([^"]*)"')
COMMENT = re.compile(r"<!--.*?-->", re.S)
ID = re.compile(r'\sid="([^"]+)"')


def pages():
    for base, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in sorted(files):
            if name.endswith(".html"):
                yield os.path.join(base, name)


def rel(path):
    return os.path.relpath(path, ROOT)


def read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def resolve(path, page):
    """Return the file an href points at, None when it is skipped, False when missing."""
    if path in SERVER_ROUTES:
        return None
    if path == "":
        return page
    if path.startswith("/"):
        candidate = os.path.join(ROOT, path.lstrip("/"))
    else:
        candidate = os.path.normpath(os.path.join(os.path.dirname(page), path))
    for option in (candidate, os.path.join(candidate, "index.html"), candidate + ".html"):
        if os.path.isfile(option):
            return option
    return False


def main():
    ids = {}
    problems = []
    checked = 0

    files = list(pages())
    for page in files:
        ids[page] = set(ID.findall(read(page)))

    for page in files:
        html = COMMENT.sub("", read(page))
        for href in ATTR.findall(html):
            if not href or href.startswith(EXTERNAL):
                continue
            path, _, fragment = href.partition("#")
            path = urllib.parse.unquote(path.split("?")[0])
            if not path and not fragment:
                continue
            checked += 1
            target = resolve(path, page)
            if target is None:
                continue
            if target is False:
                problems.append(f"{rel(page)}: '{href}' does not resolve to a file")
                continue
            if fragment and target.endswith(".html"):
                if target not in ids:
                    ids[target] = set(ID.findall(read(target)))
                if fragment not in ids[target]:
                    problems.append(
                        f"{rel(page)}: '{href}' -> no id '{fragment}' in {rel(target)}")

    for problem in problems:
        print(f"::error::{problem}")
    if problems:
        print(f"{len(problems)} broken internal reference(s) in {len(files)} pages")
        return 1
    print(f"{checked} internal references resolve across {len(files)} pages")
    return 0


if __name__ == "__main__":
    sys.exit(main())
