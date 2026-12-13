"""Generic headless-Chromium driver used by the Node probe scripts.

The Node `playwright` package is NOT installed on this machine (only Python Playwright
1.61 + its Chromium builds), so the Node scripts spawn this file:

    python scripts/browser_check.py <url> <out.json> [--screenshot path.png] [--timeout 60]
                                    [--arg=--use-gl=angle ...]

It opens <url>, waits until `window.__probe.done === true`, optionally screenshots, and
writes {"result": window.__probe, "console": [...], "pageErrors": [...]} to <out.json>.
"""
import argparse
import json
import sys
import time

from playwright.sync_api import sync_playwright


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("out")
    ap.add_argument("--screenshot")
    ap.add_argument("--timeout", type=float, default=90)
    ap.add_argument("--arg", action="append", default=[])
    ap.add_argument("--width", type=int, default=960)
    ap.add_argument("--height", type=int, default=600)
    ns = ap.parse_args()

    console, page_errors = [], []
    result = None
    with sync_playwright() as p:
        browser = p.chromium.launch(args=ns.arg)
        page = browser.new_page(viewport={"width": ns.width, "height": ns.height})
        page.on("console", lambda m: console.append(f"[{m.type}] {m.text}"))
        page.on("pageerror", lambda e: page_errors.append(str(e)))
        t0 = time.time()
        page.goto(ns.url)
        try:
            page.wait_for_function("() => window.__probe && window.__probe.done === true",
                                   timeout=ns.timeout * 1000, polling=100)
        except Exception as e:  # timeout -> still dump whatever is there
            page_errors.append(f"wait failed: {e}")
        result = page.evaluate("() => window.__probe ?? null")
        if ns.screenshot:
            page.screenshot(path=ns.screenshot)
        browser_version = browser.version
        browser.close()
    out = {"result": result, "console": console[-200:], "pageErrors": page_errors,
           "browser": browser_version, "launchArgs": ns.arg, "wallSeconds": round(time.time() - t0, 2)}
    with open(ns.out, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=2)
    ok = bool(result and result.get("done") and not result.get("error"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
