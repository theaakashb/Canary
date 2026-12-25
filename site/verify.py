#!/usr/bin/env python3
"""Checks the built public page in headless Chromium and takes pictures of it.

Run from the repository root after building the site:

    SITE_URL=https://example.com npm run build:site
    python site/verify.py          (with Playwright for Python installed)

It serves dist-site/ with site/serve.mjs (so the _headers Content-Security-Policy
is applied) and fails on:
  - any request that is not one of the page's own built files,
  - a script or console error, a missing font, a page wider than its window,
  - a visible control under 44px, or a phone guide taller than 30% of the window,
  - a broken tour step, a broken reload in a step, or a broken off-path action,
  - storage that is blocked or full breaking the page,
  - a link-preview tag or relative address that is wrong.

Pictures go to site-shots/ at the repository root.
"""

import os
import re
import socket
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist-site"
SHOTS = ROOT / "site-shots"
SHOTS_ENABLED = "--no-shots" not in sys.argv
BASE_DIR = ROOT / "site"

CHECK = """() => {
  const small = [...document.querySelectorAll('a.cn-btn, button, input:not([type=radio]):not([type=checkbox]), select, .cn-seg label, .cn-nav a, .st-foot a')]
    .filter(e => e.offsetParent && e.getBoundingClientRect().height < 43.5).map(e => (e.textContent.trim() || e.tagName).slice(0, 30));
  const guide = document.querySelector('.st-guide').getBoundingClientRect();
  return {
    wide: document.documentElement.scrollWidth - window.innerWidth,
    fonts: ['900 40px Doto', '400 16px Geist', '400 15px "Geist Mono"'].filter(f => !document.fonts.check(f)),
    small,
    guide: guide.height / window.innerHeight,
    guideH: guide.height,
    guideTop: guide.top,
    guideBottom: guide.bottom,
    cookies: document.cookie,
  };
}"""


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def allowed_paths() -> set[str]:
    paths = {"/", "/index.html"}
    for file in DIST.rglob("*"):
        if file.is_file() and file.name != "_headers":
            paths.add("/" + file.relative_to(DIST).as_posix())
    return paths


class Checker:
    def __init__(self) -> None:
        self.problems: list[str] = []
        self.allowed = allowed_paths()

    def problem(self, text: str) -> None:
        self.problems.append(text)
        print("PROBLEM", text, flush=True)

    def expect(self, condition: bool, text: str) -> None:
        if not condition:
            self.problem(text)

    def watch(self, page, label: str):
        """Attach listeners; returns (errors, requests) lists that fill as the page runs."""
        errors: list[str] = []
        requests: list[str] = []

        def on_request(request):
            url = request.url
            requests.append(url)
            if not url.startswith(self.base):
                self.problem(f"{label}: outside request {url}")
                return
            path = "/" + url[len(self.base) :].split("?")[0].split("#")[0]
            # A shared link or typed path without a file extension is answered by the
            # single-page fallback with the page itself (index.html).
            fallback = request.resource_type == "document" and "." not in path.rsplit("/", 1)[-1]
            if path not in self.allowed and not fallback:
                self.problem(f"{label}: request for a path that is not a page file: {path}")

        page.on("pageerror", lambda e: errors.append(f"page error: {e}"))
        page.on("console", lambda m: errors.append(f"console {m.type}: {m.text}") if m.type == "error" else None)
        page.on("request", on_request)
        return errors, requests

    def check_layout(self, page, label: str, phone: bool) -> None:
        got = page.evaluate(CHECK)
        if got["wide"] > 0:
            self.problem(f"{label}: page wider than its window by {got['wide']}px")
        if got["fonts"]:
            self.problem(f"{label}: fonts not loaded {got['fonts']}")
        if got["small"]:
            self.problem(f"{label}: controls under 44px {got['small']}")
        if phone and got["guide"] > 0.3:
            self.problem(f"{label}: guide covers {got['guide']:.0%} of the phone window")
        if got["cookies"]:
            self.problem(f"{label}: page set a cookie: {got['cookies']}")
        return got

    def shot(self, page, name: str) -> None:
        if not SHOTS_ENABLED:
            return
        page.wait_for_timeout(220)
        page.screenshot(path=str(SHOTS / f"{name}.png"))

    # ------------------------------------------------------------ tour

    def guide_text(self, page) -> str:
        return page.locator(".st-guide").inner_text().replace("\n", " / ")

    def wait_guide(self, page, text: str, timeout: int = 8000) -> None:
        page.locator(".st-guide", has_text=text).wait_for(timeout=timeout)

    def reach(self, page, step: str) -> None:
        """Drive the real tour to a step with the mouse."""
        self.wait_guide(page, "Start the tour")
        if step == "1":
            return
        page.get_by_role("button", name="Start the tour").click()
        self.wait_guide(page, "Add monitor")
        if step == "2":
            return
        page.locator("[data-ring]").click()
        self.wait_guide(page, "We filled this in")
        if step == "2b":
            return
        page.locator("[data-ring]").click()
        if step == "3a":
            self.wait_guide(page, "Waiting for the first check")
            return
        self.wait_guide(page, "is up")
        if step == "3":
            return
        page.get_by_role("button", name="Take it down").click()
        self.wait_guide(page, "failed two checks", timeout=10000)
        if step == "4":
            return
        page.get_by_role("button", name="Bring it back").click()
        self.wait_guide(page, "is back up", timeout=8000)
        if step == "5":
            return
        page.get_by_role("button", name="Finish the tour").click()
        self.wait_guide(page, "That’s the tour")

    def full_tour(self, browser, width: int, height: int, theme: str, shots: bool) -> None:
        label = f"tour {width} {theme}"
        context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
        page = context.new_page()
        errors, requests = self.watch(page, label)
        page.goto(f"{self.base}?theme={theme}", wait_until="networkidle")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(500)
        phone = width <= 720

        self.wait_guide(page, "1 of 5")
        self.expect("Start the tour" in self.guide_text(page), f"{label}: step 1 words")
        self.expect(page.locator("[data-ring]").count() == 0, f"{label}: step 1 has a ring")
        self.check_layout(page, f"{label} step1", phone)
        if shots:
            self.shot(page, f"step1-{theme}-{width}")
            if SHOTS_ENABLED:
                page.screenshot(path=str(SHOTS / f"page-{theme}-{width}.png"), full_page=True)
        self.expect(page.locator(".cn-hero .cn-headline").inner_text() == "Still singing", f"{label}: opening board is not healthy")
        self.expect("15 of 18 are up" in page.locator(".cn-lead").first.inner_text(), f"{label}: opening counts")

        # Step 1 -> 2
        page.get_by_role("button", name="Start the tour").click()
        self.wait_guide(page, "Press “Add monitor”")
        page.wait_for_timeout(350)
        self.expect("2 of 5" in self.guide_text(page), f"{label}: step 2 count")
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: step 2 ring")
        self.check_layout(page, f"{label} step2", phone)
        if shots:
            self.shot(page, f"step2-{theme}-{width}")

        # Step 2 -> 2b: prefilled form
        page.locator("[data-ring]").click()
        self.wait_guide(page, "We filled this in")
        page.wait_for_timeout(500)
        self.expect(page.locator("#f-name").input_value() == "My site", f"{label}: name not prefilled")
        self.expect(page.locator("#f-url").input_value() == "https://my-site.example.com/", f"{label}: address not prefilled")
        self.expect(page.locator('input[name="f-channel"][value="telegram"]').is_checked(), f"{label}: Telegram not chosen")
        self.expect(page.locator("#f-bot").input_value() != "", f"{label}: bot token not filled")
        self.expect(page.locator("#f-chat").input_value() == "-1000000000000", f"{label}: chat ID not filled")
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: Save not ringed")
        self.check_layout(page, f"{label} step2b", phone)
        if shots:
            self.shot(page, f"step2-form-{theme}-{width}")

        # Step 2b -> 3a: the row has no data, the side page is not left open
        page.locator("[data-ring]").click()
        self.wait_guide(page, "Waiting for the first check")
        page.wait_for_timeout(350)
        self.expect(page.locator("dialog.cn-side").count() == 0, f"{label}: side page left open after Save")
        self.expect("My site" in page.locator("[data-ring]").inner_text(), f"{label}: new row not ringed")
        self.expect("No data" in page.locator("[data-ring]").inner_text(), f"{label}: new row is not No data")
        self.check_layout(page, f"{label} step3a", phone)
        if shots:
            self.shot(page, f"step3-waiting-{theme}-{width}")

        # Step 3: first check passes
        self.wait_guide(page, "My site is up")
        page.wait_for_timeout(350)
        self.expect("Take it down" in self.guide_text(page), f"{label}: Take it down missing")
        self.expect("My site" in page.locator("[data-ring]").inner_text(), f"{label}: step 3 row ring")
        self.check_layout(page, f"{label} step3", phone)
        if shots:
            self.shot(page, f"step3-{theme}-{width}")

        self.expect(page.title() == "Canary: an uptime monitor you run yourself", f"{label}: tab title changed to {page.title()!r}")

        # Step 4: two failures
        page.get_by_role("button", name="Take it down").click()
        self.wait_guide(page, "failed two checks", timeout=10000)
        page.wait_for_timeout(400)
        self.expect(page.locator(".cn-headline").inner_text() == "1 is down", f"{label}: headline not down")
        self.expect("My site has been down for" in page.locator(".cn-lead").first.inner_text(), f"{label}: down sentence missing")
        self.expect(page.get_by_role("button", name="Pause it for 1 hour").count() == 1, f"{label}: pause button missing")
        self.expect("My site" in page.locator(".st-msg").inner_text() and "down (was up)," in page.locator(".st-msg").inner_text(), f"{label}: down message")
        self.check_layout(page, f"{label} step4", phone)
        if shots:
            self.shot(page, f"step4-down-{theme}-{width}")

        # Step 5: recovery, ring on today
        page.get_by_role("button", name="Bring it back").click()
        self.wait_guide(page, "is back up", timeout=8000)
        page.wait_for_timeout(400)
        msg = page.locator(".st-msg").inner_text()
        self.expect("My site" in msg and "recovered (was down)" in msg and "after it went down" in msg, f"{label}: recovery message")
        self.expect(page.locator(".cn-headline").inner_text() == "Still singing", f"{label}: headline not back to singing")
        label_days = page.locator("tr:has-text('My site') .cn-days").get_attribute("aria-label") or ""
        self.expect("down earlier today" in label_days, f"{label}: today has no ring: {label_days!r}")
        self.check_layout(page, f"{label} step5", phone)
        if shots:
            self.shot(page, f"step5-recovered-{theme}-{width}")

        # Done
        page.get_by_role("button", name="Finish the tour").click()
        self.wait_guide(page, "That’s the tour")
        page.wait_for_timeout(300)
        self.expect("Run your own" in self.guide_text(page) and "Start over" in self.guide_text(page), f"{label}: done buttons")
        self.expect(page.locator("[data-ring]").count() == 0, f"{label}: ring left after the tour")
        self.check_layout(page, f"{label} done", phone)
        if shots:
            self.shot(page, f"step6-free-{theme}-{width}")

        # Run your own goes to the section
        page.get_by_role("link", name="Run your own").click()
        page.wait_for_timeout(250)
        run_top = page.evaluate("document.getElementById('run').getBoundingClientRect().top")
        self.expect(-5 <= run_top < height, f"{label}: Run your own did not bring its section into view ({run_top})")

        # Start over clears the demo data and returns to step 1
        page.get_by_role("button", name="Start over").click()
        self.wait_guide(page, "1 of 5")
        page.wait_for_timeout(500)
        self.expect(page.locator("tr:has-text('My site')").count() == 0, f"{label}: Start over kept the added monitor")
        self.expect("15 of 18 are up" in page.locator(".cn-lead").first.inner_text(), f"{label}: Start over did not reset the board")

        if errors:
            self.problem(f"{label}: {errors}")
        context.close()

    # ------------------------------------------------------------ keyboard

    def keyboard_tour(self, browser) -> None:
        label = "keyboard 1440"
        context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        page = context.new_page()
        errors, _ = self.watch(page, label)
        page.goto(self.base, wait_until="networkidle")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(500)

        def active():
            return page.evaluate("() => ({tag: document.activeElement.tagName, text: (document.activeElement.innerText || document.activeElement.getAttribute('aria-label') || '').trim().slice(0, 40), inGuide: !!document.activeElement.closest('.st-guide'), inApp: !!document.activeElement.closest('[data-app]')})")

        # Tab order: Go to the demo first, GitHub, then the guide's first button.
        page.keyboard.press("Tab")
        self.expect(active()["text"] == "Go to the demo", f"{label}: first Tab is {active()}")
        page.keyboard.press("Tab")
        self.expect(active()["text"] == "GitHub", f"{label}: second Tab is {active()}")
        page.keyboard.press("Tab")
        self.expect(active()["inGuide"] and active()["text"] == "Start the tour", f"{label}: third Tab is {active()}")

        # Start the tour with Enter.
        page.keyboard.press("Enter")
        self.wait_guide(page, "Press “Add monitor”")
        page.wait_for_timeout(250)
        # Tab from the top until Add monitor is focused, then Enter.
        found = False
        for _ in range(40):
            page.keyboard.press("Tab")
            if active()["text"] == "Add monitor":
                found = True
                break
        self.expect(found, f"{label}: Tab never reached Add monitor")
        page.keyboard.press("Enter")
        self.wait_guide(page, "We filled this in")
        page.wait_for_timeout(400)
        self.expect(page.locator("#f-name").input_value() == "My site", f"{label}: keyboard form not prefilled")
        found = False
        for _ in range(40):
            page.keyboard.press("Tab")
            if active()["text"] == "Save":
                found = True
                break
        self.expect(found, f"{label}: Tab never reached Save")
        page.keyboard.press("Enter")
        self.wait_guide(page, "Waiting for the first check")
        page.wait_for_timeout(500)
        # After Save, focus is where the real dashboard puts it (not moved by the guide).
        after_save = active()
        self.expect(after_save["inApp"], f"{label}: focus after Save is not in the dashboard: {after_save}")

        # Wait for the first check without touching focus: the guide must not move it.
        before = active()
        self.wait_guide(page, "My site is up")
        page.wait_for_timeout(250)
        self.expect(active() == before, f"{label}: guide moved focus on the first check: {before} -> {active()}")

        # Tab to Take it down, then Enter; the guide's button keeps focus as it changes.
        found = False
        for _ in range(80):
            page.keyboard.press("Tab")
            if active()["text"] == "Take it down":
                found = True
                break
        self.expect(found, f"{label}: Tab never reached Take it down")
        page.keyboard.press("Enter")
        self.wait_guide(page, "failed two checks", timeout=10000)
        page.wait_for_timeout(250)
        self.expect(active()["inGuide"] and active()["text"] == "Bring it back", f"{label}: focus did not stay on the guide's button at step 4: {active()}")
        page.keyboard.press("Enter")
        self.wait_guide(page, "is back up", timeout=8000)
        page.wait_for_timeout(250)
        self.expect(active()["inGuide"] and active()["text"] == "Finish the tour", f"{label}: focus did not stay on the guide's button at step 5: {active()}")
        page.keyboard.press("Enter")
        self.wait_guide(page, "That’s the tour")
        if errors:
            self.problem(f"{label}: {errors}")
        context.close()

        # Phone: two Tabs reach the guide (GitHub is hidden).
        context = browser.new_context(viewport={"width": 390, "height": 844}, reduced_motion="reduce")
        page = context.new_page()
        self.watch(page, "keyboard 390")
        page.goto(self.base, wait_until="networkidle")
        page.wait_for_timeout(400)
        page.keyboard.press("Tab")
        self.expect(page.evaluate("document.activeElement.textContent.trim()") == "Go to the demo", "keyboard 390: first Tab")
        page.keyboard.press("Tab")
        self.expect(page.evaluate("!!document.activeElement.closest('.st-guide')"), "keyboard 390: second Tab is not in the guide")
        context.close()

    # ------------------------------------------------------------ history strips

    def history_strips(self, browser) -> None:
        for width, height in ((1440, 900), (390, 844)):
            for theme in ("dark", "light"):
                label = f"history {width} {theme}"
                context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
                page = context.new_page()
                errors, _ = self.watch(page, label)
                page.goto(f"{self.base}?theme={theme}", wait_until="networkidle")
                page.evaluate("localStorage.clear()")
                page.reload(wait_until="networkidle")
                page.wait_for_timeout(400)
                page.get_by_role("button", name="Skip the tour").click()
                page.wait_for_timeout(300)
                page.get_by_role("button", name="Open all").click()
                page.wait_for_timeout(250)
                page.locator("a[data-monitor]:visible", has_text="Shop front").first.click()
                page.wait_for_timeout(900)
                side = page.locator("dialog.cn-side")
                self.expect("could not be loaded" not in side.inner_text(), f"{label}: history error shown")
                strips = side.locator(".cn-bars-history")
                self.expect(strips.count() == 2, f"{label}: expected two history strips, found {strips.count()}")
                if strips.count() == 2:
                    counts = [strips.nth(i).locator("i").count() for i in range(2)]
                    self.expect(counts == [168, 365], f"{label}: strip bar counts are {counts}")
                    for i in range(2):
                        strip = strips.nth(i)
                        strip.scroll_into_view_if_needed()
                        page.wait_for_timeout(150)
                        data_bars = strip.locator("i:not(.cn-bar-none)").count()
                        self.expect(data_bars > 0, f"{label}: strip {i} has no data bars")
                        box = strip.bounding_box()
                        self.expect(box is not None and box["height"] > 0 and box["width"] > 0, f"{label}: strip {i} is not visible")
                    self.expect("Nothing recorded yet" not in side.inner_text(), f"{label}: a recorded monitor says nothing is recorded")
                self.check_layout(page, f"{label}", width <= 720)
                if errors:
                    self.problem(f"{label}: {errors}")
                context.close()

    # ------------------------------------------------------------ Back and Forward

    def history_nav(self, browser) -> None:
        for entry in ("/", "/#demo", "/index.html"):
            label = f"history {entry}"
            start = self.base.rstrip("/") + entry

            def open_start():
                context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
                page = context.new_page()
                errors, _ = self.watch(page, label)
                page.goto(start, wait_until="networkidle")
                page.wait_for_timeout(500)
                self.wait_guide(page, "1 of 5")
                return page, errors, context

            # A monitor's sheet.
            page, errors, context = open_start()
            page.get_by_role("button", name="Open all").click()
            page.wait_for_timeout(250)
            page.locator("a[data-monitor]:visible").first.click()
            page.wait_for_timeout(500)
            self.expect(page.locator("dialog.cn-side").count() == 1, f"{label}: monitor sheet did not open")
            page.go_back()
            page.wait_for_timeout(600)
            self.expect(page.locator("dialog.cn-side").count() == 0, f"{label}: Back did not close the monitor sheet")
            self.expect(page.locator(".cn-headline").inner_text() == "Still singing", f"{label}: Back from a sheet did not return to the board")
            page.go_forward()
            page.wait_for_timeout(600)
            self.expect(page.locator("dialog.cn-side").count() == 1, f"{label}: Forward did not reopen the monitor sheet")
            if errors:
                self.problem(f"{label}: {errors}")
            context.close()

            # Settings.
            page, errors, context = open_start()
            page.locator(".cn-nav a", has_text="Settings").click()
            page.wait_for_timeout(400)
            self.expect(page.locator("[data-app] h1").first.inner_text() == "Settings", f"{label}: Settings did not open")
            page.go_back()
            page.wait_for_timeout(600)
            self.expect(page.locator(".cn-headline").inner_text() == "Still singing", f"{label}: Back did not leave Settings")
            page.go_forward()
            page.wait_for_timeout(600)
            self.expect(page.locator("[data-app] h1").first.inner_text() == "Settings", f"{label}: Forward did not return to Settings")
            if errors:
                self.problem(f"{label}: {errors}")
            context.close()

            # Add monitor.
            page, errors, context = open_start()
            page.locator(".cn-nav .cn-btn-primary").click()
            page.wait_for_timeout(400)
            self.expect(page.locator("#f-name").count() == 1, f"{label}: Add monitor did not open")
            page.go_back()
            page.wait_for_timeout(600)
            self.expect(page.locator(".cn-headline").inner_text() == "Still singing", f"{label}: Back did not leave Add monitor")
            page.go_forward()
            page.wait_for_timeout(600)
            self.expect(page.locator("#f-name").count() == 1, f"{label}: Forward did not return to Add monitor")
            if errors:
                self.problem(f"{label}: {errors}")
            context.close()

            # A tour step (the form, step 2).
            page, errors, context = open_start()
            page.get_by_role("button", name="Start the tour").click()
            self.wait_guide(page, "Press “Add monitor”")
            page.locator("[data-ring]").click()
            self.wait_guide(page, "We filled this in")
            page.wait_for_timeout(400)
            page.go_back()
            page.wait_for_timeout(600)
            self.expect(page.locator(".cn-headline").inner_text() == "Still singing", f"{label}: Back did not leave the tour form")
            self.expect("Press “Add monitor”" in self.guide_text(page), f"{label}: Back from the tour form left the guide empty: {self.guide_text(page)}")
            page.go_forward()
            page.wait_for_timeout(600)
            self.wait_guide(page, "We filled this in")
            self.expect(page.locator("#f-name").count() == 1, f"{label}: Forward did not return to the tour form")
            if errors:
                self.problem(f"{label}: {errors}")
            context.close()

    # ------------------------------------------------------------ new tab links

    def new_tab_links(self, browser) -> None:
        label = "new tab monitor"
        context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        page = context.new_page()
        errors, _ = self.watch(page, label)
        page.goto(self.base, wait_until="networkidle")
        page.wait_for_timeout(500)
        page.get_by_role("button", name="Open all").click()
        page.wait_for_timeout(250)
        link = page.locator("a[data-monitor]:visible").first
        href = link.get_attribute("href") or ""
        self.expect(href.startswith("#/monitors/"), f"{label}: monitor link is not a hash address: {href}")
        tab = context.new_page()
        tab_errors, _ = self.watch(tab, f"{label} tab")
        tab.goto(self.base.rstrip("/") + href, wait_until="networkidle")
        tab.wait_for_timeout(600)
        self.expect(tab.locator("dialog.cn-side").count() == 1, f"{label}: the address did not open the monitor sheet")
        self.expect(tab.evaluate("document.fonts.check('400 16px Geist')"), f"{label}: styles and fonts did not load in the new tab")
        self.expect(tab.evaluate("document.documentElement.scrollWidth - innerWidth") <= 0, f"{label}: new tab is wider than its window")
        if tab_errors:
            self.problem(f"{label} tab: {tab_errors}")
        tab.close()
        if errors:
            self.problem(f"{label}: {errors}")
        context.close()

    # ------------------------------------------------------------ prefill keeps typing

    def prefill_keeps_typing(self, browser) -> None:
        label = "prefill keeps typing"
        context = browser.new_context(viewport={"width": 390, "height": 844}, reduced_motion="reduce")
        page = context.new_page()
        errors, _ = self.watch(page, label)
        page.goto(self.base, wait_until="networkidle")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(400)
        # Type into the fields in the same moment the form appears, before the tour prefills it.
        page.evaluate(
            """() => {
              const app = document.querySelector('[data-app]');
              const observer = new MutationObserver(() => {
                const name = document.querySelector('#f-name');
                const url = document.querySelector('#f-url');
                if (!name || name.dataset.typed) return;
                name.dataset.typed = '1';
                name.value = 'Typed first';
                name.dispatchEvent(new Event('input', { bubbles: true }));
                if (url) {
                  url.value = 'https://typed-first.example.com/';
                  url.dispatchEvent(new Event('input', { bubbles: true }));
                }
                observer.disconnect();
              });
              observer.observe(app, { childList: true, subtree: true });
            }"""
        )
        page.get_by_role("link", name="Add monitor").click()
        self.wait_guide(page, "We filled in the rest")
        page.wait_for_timeout(600)
        self.expect(page.locator("#f-name").input_value() == "Typed first", f"{label}: the prefill replaced the typed name")
        self.expect(page.locator("#f-url").input_value() == "https://typed-first.example.com/", f"{label}: the prefill replaced the typed address")
        self.expect(page.locator('input[name="f-channel"][value="none"]').is_checked(), f"{label}: the prefill changed the typed form's channel")
        page.locator("[data-ring]").click()
        self.wait_guide(page, "Waiting for the first check of Typed first")
        self.wait_guide(page, "Typed first is up")
        page.get_by_role("button", name="Take it down").click()
        self.wait_guide(page, "Typed first failed two checks in a row. It has no alert channel, so nobody is told.", timeout=10000)
        if errors:
            self.problem(f"{label}: {errors}")
        context.close()

    # ------------------------------------------------------------ whose text it is

    def says_who_filled(self, browser) -> None:
        all_, rest, todo = "We filled this in for you.", "We filled in the rest for you.", "Fill in the form, then press"
        cases = [
            ("push link", "?type=push", [], {}, all_, all_),
            ("webhook", "", ["Webhook"], {"#f-hook": "hook.example.com/x"}, todo, rest),
            ("port", "", ["Port"], {"#f-host": "db.example.com", "#f-port": "99999"}, todo, rest),
            ("gotify, then push", "", ["Gotify"], {"#f-hook": "https://gotify.example.com", "#f-gotifyToken": "invented"}, todo, rest),
            ("webhook, then telegram", "", ["Webhook", "Telegram"], {}, all_, all_),
        ]
        for name, query, choices, typed, before, after in cases:
            label = f"who filled: {name}"
            context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
            page = context.new_page()
            errors, _ = self.watch(page, label)
            page.goto(f"{self.base}#/add{query}", wait_until="networkidle")
            self.wait_guide(page, all_)
            for choice in choices:
                page.locator(".cn-seg label", has_text=choice).click()
            self.wait_guide(page, before)
            for field, text in typed.items():
                page.locator(field).fill(text)
            if name == "gotify, then push":
                page.locator(".cn-seg label", has_text="Push").click()
            elif typed:
                page.locator("[data-ring]").click()
                page.locator("form.cn-form .cn-error").wait_for()
            self.wait_guide(page, after)
            print(f"{label}: {self.guide_text(page)!r}", flush=True)
            if errors:
                self.problem(f"{label}: {errors}")
            context.close()

    # ------------------------------------------------------------ step 1, own monitor

    def step1_add(self, browser) -> None:
        for kind in ("pull", "push"):
            label = f"step1 add {kind}"
            context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
            page = context.new_page()
            errors, _ = self.watch(page, label)
            page.goto(self.base, wait_until="networkidle")
            page.evaluate("localStorage.clear()")
            page.reload(wait_until="networkidle")
            page.wait_for_timeout(400)
            name = "Mine own" if kind == "pull" else "Night job"
            # From step 1, Add monitor joins the tour at the form.
            page.get_by_role("link", name="Add monitor").click()
            self.wait_guide(page, "We filled this in")
            page.wait_for_timeout(500)
            self.expect(page.evaluate("document.activeElement.id") == "main-title", f"{label}: filling in the form moved the focus")
            self.expect("Your browser filled this in" not in page.locator("form.cn-form").inner_text(), f"{label}: the form blames the browser for the tour's values")
            page.locator(".cn-seg label", has_text="Webhook").click()
            self.wait_guide(page, "Fill in the form")
            page.locator(".cn-seg label", has_text="Telegram").click()
            self.wait_guide(page, "We filled this in")
            self.expect(page.locator("[data-ring]").count() == 1, f"{label}: Save not ringed after joining at step 1")
            self.expect(page.get_by_role("button", name="Start the tour").count() == 0, f"{label}: Start the tour is still offered over the form")
            if kind == "push":
                page.locator(".cn-seg label", has_text="Push").click()
                page.wait_for_timeout(300)
            page.locator("#f-name").fill(name)
            if kind == "pull":
                page.locator("#f-url").fill("https://mine.example.com/")
            page.wait_for_timeout(250)
            self.expect(page.locator("#f-name").input_value() == name, f"{label}: typed name was replaced")
            if kind == "pull":
                self.expect(page.locator("#f-url").input_value() == "https://mine.example.com/", f"{label}: typed address was replaced")
            page.locator("[data-ring]").click()
            self.wait_guide(page, f"Waiting for the first check of {name}")
            self.wait_guide(page, f"{name} is up")
            page.wait_for_timeout(300)
            page.get_by_role("button", name="Take it down").click()
            if kind == "push":
                self.wait_guide(page, f"{name} missed its deadline", timeout=10000)
            else:
                self.wait_guide(page, f"{name} failed two checks in a row", timeout=10000)
            page.get_by_role("button", name="Bring it back").click()
            self.wait_guide(page, f"{name} is back up", timeout=8000)
            page.get_by_role("button", name="Finish the tour").click()
            self.wait_guide(page, "That’s the tour")
            if errors:
                self.problem(f"{label}: {errors}")
            context.close()

    # ------------------------------------------------------------ off the path

    def off_path(self, browser) -> None:
        label = "off-path"
        context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        page = context.new_page()
        errors, _ = self.watch(page, label)
        page.goto(self.base, wait_until="networkidle")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(400)

        page.get_by_role("button", name="Start the tour").click()
        self.wait_guide(page, "Press “Add monitor”")

        # Step 2: go elsewhere and come back; the ring returns.
        page.locator(".cn-nav a", has_text="Settings").click()
        page.wait_for_timeout(300)
        self.expect("2 of 5" in self.guide_text(page), f"{label}: left step 2")
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: Add monitor ring missing on another screen")
        page.locator(".cn-nav a", has_text="Monitors").click()
        page.wait_for_timeout(300)

        # Step 2b: leaving the form keeps the step; returning prefills again and rings Save.
        page.locator("[data-ring]").click()
        self.wait_guide(page, "We filled this in")
        page.wait_for_timeout(300)
        page.get_by_role("link", name="Cancel").click()
        page.wait_for_timeout(300)
        self.expect("Press “Add monitor”" in self.guide_text(page), f"{label}: leaving the form did not show the way back: {self.guide_text(page)}")
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: Add monitor ring missing after leaving the form")
        page.locator("[data-ring]").click()
        self.wait_guide(page, "We filled this in")
        page.wait_for_timeout(500)
        self.expect(page.locator("#f-name").input_value() == "My site", f"{label}: form not prefilled after returning")
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: Save ring missing after returning")

        # Type a group and a new name; Save opens the group and the guide uses the name.
        page.locator("#f-name").fill("Shop watch")
        page.locator("#f-group").fill("Typed group")
        page.locator("#f-url").fill("https://typed-address.example.com/")
        page.locator("#f-bot").fill("123456789:typed-invented-token-000000")
        page.locator("[data-ring]").click()
        self.wait_guide(page, "Waiting for the first check of Shop watch")
        page.wait_for_timeout(400)
        ring = page.locator("[data-ring]")
        self.expect(ring.count() == 1 and ring.is_visible(), f"{label}: new row in a group not opened/ringed")
        self.expect("Shop watch" in ring.inner_text(), f"{label}: new row is not the saved one")

        # Pause the monitor in step 3: the guide says so and Take it down still works.
        self.wait_guide(page, "Shop watch is up")
        page.wait_for_timeout(300)
        ring.locator("a.cn-monitor").click()
        page.wait_for_timeout(400)
        page.locator("dialog.cn-side button", has_text="Pause").click()
        page.wait_for_timeout(250)
        page.locator("dialog.cn-dialog button", has_text="Pause").click()
        page.wait_for_timeout(400)
        page.locator("dialog.cn-side [data-close]").click()
        page.wait_for_timeout(400)
        self.expect("3 of 5" in self.guide_text(page), f"{label}: pausing changed step 3")
        self.expect("Shop watch is paused. Take it down to see what Canary does." in self.guide_text(page), f"{label}: paused step 3 words: {self.guide_text(page)}")
        self.expect(page.get_by_role("button", name="Take it down").is_enabled(), f"{label}: Take it down disabled while paused")
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: ring lost while paused")

        # Navigate away in step 3 and come back: the ring returns.
        page.locator(".cn-nav a", has_text="Alerts").click()
        page.wait_for_timeout(300)
        self.expect(page.locator("[data-ring]").count() == 0, f"{label}: ring on another screen in step 3")
        page.locator(".cn-nav a", has_text="Monitors").click()
        page.wait_for_timeout(400)
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: ring did not return in step 3")

        # Step 4: Take it down resumes the paused monitor, then fails twice.
        page.get_by_role("button", name="Take it down").click()
        self.wait_guide(page, "failed two checks", timeout=10000)
        page.wait_for_timeout(300)

        # Pause at step 4 from the top button: the guide says so, hides the message,
        # and Bring it back stays enabled (it resumes first).
        page.get_by_role("button", name="Pause it for 1 hour").click()
        page.wait_for_timeout(250)
        page.locator("dialog.cn-dialog button", has_text="Pause").click()
        page.wait_for_timeout(500)
        self.expect("Shop watch is paused. Bring it back to continue the tour." in self.guide_text(page), f"{label}: paused step 4 words: {self.guide_text(page)}")
        self.expect(page.locator(".st-msg").count() == 0, f"{label}: message shown while paused")
        self.expect(page.get_by_role("button", name="Bring it back").is_enabled(), f"{label}: Bring it back disabled while paused")
        page.get_by_role("button", name="Bring it back").click()
        self.wait_guide(page, "is back up", timeout=8000)
        page.wait_for_timeout(400)
        self.expect(page.locator(".cn-headline").inner_text() == "Still singing", f"{label}: not back up after paused step 4")

        # Delete in step 5: the guide says what happened and offers the next step.
        page.locator("tr:has-text('Shop watch') a.cn-monitor").first.click()
        page.wait_for_timeout(400)
        page.locator("dialog.cn-side a", has_text="Edit").click()
        page.wait_for_timeout(400)
        page.get_by_role("button", name="Delete monitor").first.click()
        page.wait_for_timeout(250)
        page.locator("dialog.cn-dialog button", has_text="Delete monitor").click()
        page.wait_for_timeout(500)
        self.wait_guide(page, "Your monitor was deleted. That’s the tour.")
        self.expect("Run your own" in self.guide_text(page), f"{label}: last state after deleting the tour monitor")

        # Skip from the middle goes to the last state.
        page.get_by_role("button", name="Start over").click()
        self.wait_guide(page, "1 of 5")
        page.wait_for_timeout(400)
        page.get_by_role("button", name="Start the tour").click()
        self.wait_guide(page, "Press “Add monitor”")
        page.get_by_role("button", name="Skip the tour").click()
        self.wait_guide(page, "That’s the tour")

        if errors:
            self.problem(f"{label}: {errors}")
        context.close()

    # ------------------------------------------------------------ reloads

    def reloads(self, browser) -> None:
        label = "reload"
        context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        page = context.new_page()
        errors, _ = self.watch(page, label)
        page.goto(self.base, wait_until="networkidle")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(400)

        def reload():
            page.reload(wait_until="networkidle")
            page.wait_for_timeout(500)

        # Step 1
        self.wait_guide(page, "1 of 5")
        reload()
        self.wait_guide(page, "1 of 5")

        # Step 2
        page.get_by_role("button", name="Start the tour").click()
        self.wait_guide(page, "Press “Add monitor”")
        reload()
        self.wait_guide(page, "Press “Add monitor”")
        page.wait_for_timeout(400)
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: step 2 ring after reload")

        # Step 2b (hash route #/add)
        page.locator("[data-ring]").click()
        self.wait_guide(page, "We filled this in")
        page.wait_for_timeout(400)
        self.expect("#/add" in page.url, f"{label}: form address not in the hash: {page.url}")
        reload()
        self.wait_guide(page, "We filled this in")
        page.wait_for_timeout(500)
        self.expect(page.locator("#f-name").input_value() == "My site", f"{label}: form not prefilled after reload")
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: Save ring after reload")

        # Step 3 waiting: save then reload at once
        page.locator("[data-ring]").click()
        self.wait_guide(page, "Waiting for the first check")
        reload()
        self.wait_guide(page, "My site")
        self.expect(page.locator("dialog.cn-side").count() == 0, f"{label}: side page reopened on reload")
        self.wait_guide(page, "My site is up")
        page.wait_for_timeout(400)
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: step 3 ring after reload")

        # Step 3 up
        reload()
        self.wait_guide(page, "My site is up")
        page.wait_for_timeout(400)
        self.expect(page.locator("[data-ring]").count() == 1, f"{label}: step 3 up ring after reload")

        # Step 4 down
        page.get_by_role("button", name="Take it down").click()
        self.wait_guide(page, "failed two checks", timeout=10000)
        reload()
        self.wait_guide(page, "failed two checks")
        page.wait_for_timeout(400)
        self.expect(page.locator(".cn-headline").inner_text() == "1 is down", f"{label}: down state lost on reload")
        self.expect("down (was up)," in page.locator(".st-msg").inner_text(), f"{label}: down message lost on reload")

        # Step 5 recovered
        page.get_by_role("button", name="Bring it back").click()
        self.wait_guide(page, "is back up", timeout=8000)
        page.wait_for_timeout(300)
        reload()
        self.wait_guide(page, "is back up")
        page.wait_for_timeout(400)
        self.expect("recovered (was down)" in page.locator(".st-msg").inner_text(), f"{label}: recovery message lost on reload")
        days = page.locator("tr:has-text('My site') .cn-days").get_attribute("aria-label") or ""
        self.expect("down earlier today" in days, f"{label}: today ring lost on reload")

        # Done
        page.get_by_role("button", name="Finish the tour").click()
        self.wait_guide(page, "That’s the tour")
        reload()
        self.wait_guide(page, "That’s the tour")

        # A shared hash link to Settings, and a direct path served by the fallback.
        page.goto(self.base + "#/settings", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("[data-app] h1").first.inner_text() == "Settings", f"{label}: #/settings did not open Settings")
        page.goto(self.base + "settings", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("[data-app] h1").first.inner_text() == "Settings", f"{label}: /settings did not open Settings")
        page.goto(self.base + "nowhere", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("[data-app] h1").first.inner_text() == "Still singing", f"{label}: unknown path did not open the monitors")
        page.goto(self.base + "#/import", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("[data-app] h1").first.inner_text() == "Still singing", f"{label}: #/import did not lead back to the board")
        page.goto(self.base + "import", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("[data-app] h1").first.inner_text() == "Still singing", f"{label}: /import did not lead back to the board")
        page.goto(self.base + "#/import/", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("[data-app] h1").first.inner_text() == "Still singing", f"{label}: #/import/ did not lead back to the board")
        page.goto(self.base + "#/import//", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("[data-app] h1").first.inner_text() == "Still singing", f"{label}: #/import// did not lead back to the board")
        page.goto(self.base + "#/nonsense", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("[data-app] h1").first.inner_text() == "Not found", f"{label}: an unknown hash path left the demo empty")
        self.expect("There is no page at this address." in page.locator("[data-app]").inner_text(), f"{label}: unknown hash path has no message")
        # Reload inside a monitor's side page and edit form.
        page.goto(self.base + "#/monitors/shop", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("dialog.cn-side").count() == 1, f"{label}: #/monitors/shop did not open the side page")
        page.goto(self.base + "#/monitors/shop/edit", wait_until="networkidle")
        page.wait_for_timeout(500)
        self.expect(page.locator("#f-name").input_value() == "Shop front", f"{label}: #/monitors/shop/edit did not open the edit form")

        if errors:
            self.problem(f"{label}: {errors}")
        context.close()

    # ------------------------------------------------------------ storage

    def storage(self, browser) -> None:
        for mode in ("blocked", "full"):
            label = f"storage {mode}"
            context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
            page = context.new_page()
            errors, _ = self.watch(page, label)
            if mode == "blocked":
                page.add_init_script(
                    """
                    Object.defineProperty(window, 'localStorage', {
                      get() { throw new DOMException('Storage is blocked', 'SecurityError'); }
                    });
                    """
                )
            else:
                page.add_init_script(
                    """
                    const original = Storage.prototype.setItem;
                    Storage.prototype.setItem = function (key, value) {
                      if (String(key).startsWith('canary.demo')) throw new DOMException('Quota exceeded', 'QuotaExceededError');
                      return original.call(this, key, value);
                    };
                    const remove = Storage.prototype.removeItem;
                    Storage.prototype.removeItem = function (key) {
                      if (String(key).startsWith('canary.demo')) throw new DOMException('Storage is blocked', 'SecurityError');
                      return remove.call(this, key);
                    };
                    """
                )
            page.goto(self.base, wait_until="networkidle")
            page.wait_for_timeout(500)
            self.wait_guide(page, "1 of 5")
            self.expect(page.locator(".cn-headline").inner_text() == "Still singing", f"{label}: board did not load")
            # The tour and an added monitor still work in memory.
            page.get_by_role("button", name="Start the tour").click()
            self.wait_guide(page, "Press “Add monitor”")
            page.locator("[data-ring]").click()
            self.wait_guide(page, "We filled this in")
            page.wait_for_timeout(500)
            page.locator("[data-ring]").click()
            self.wait_guide(page, "Waiting for the first check")
            self.wait_guide(page, "My site is up")
            page.wait_for_timeout(300)
            # Start over still works with storage throwing.
            page.get_by_role("button", name="Skip the tour").click()
            self.wait_guide(page, "That’s the tour")
            page.get_by_role("button", name="Start over").click()
            self.wait_guide(page, "1 of 5")
            page.wait_for_timeout(400)
            self.expect(page.locator("tr:has-text('My site')").count() == 0, f"{label}: Start over did not reset")
            if errors:
                self.problem(f"{label}: {errors}")
            context.close()

    # ------------------------------------------------------------ no network

    def no_network(self, browser) -> None:
        label = "no network"
        context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        page = context.new_page()
        errors, requests = self.watch(page, label)
        response = page.goto(self.base, wait_until="networkidle")
        csp = response.headers.get("content-security-policy", "")
        for part in ["default-src 'none'", "script-src 'self'", "connect-src 'none'", "font-src 'self'", "img-src 'self'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'"]:
            self.expect(part in csp, f"{label}: CSP missing {part!r}")
        # The page, under any path, forbids Cloudflare's script injection; other files stay compressible.
        cached = "public, max-age=0, must-revalidate"
        files = [f.relative_to(DIST).as_posix() for f in DIST.rglob("*") if f.is_file() and f.name not in ("_headers", "index.html")]
        for path in ["", "settings", "monitors/api/edit", *files]:
            want = cached if path in files else f"{cached}, no-transform"
            got = page.request.get(self.base + path).headers.get("cache-control")
            self.expect(got == want, f"{label}: Cache-Control of /{path} is {got!r}, not {want!r}")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(400)

        # Type an address and a Telegram token, save, and press Send test in both places.
        page.get_by_role("button", name="Start the tour").click()
        self.wait_guide(page, "Press “Add monitor”")
        page.locator("[data-ring]").click()
        self.wait_guide(page, "We filled this in")
        page.wait_for_timeout(500)
        page.locator("#f-url").fill("https://typed-address.example.com/")
        page.locator("#f-bot").fill("987654321:typed-invented-token-000000")
        page.locator("#f-chat").fill("-1000000001234")
        page.locator(".cn-more > summary").click()
        page.locator("#f-keyword").fill("typed keyword")
        page.locator("[data-ring]").click()
        self.wait_guide(page, "My site is up")
        page.wait_for_timeout(300)
        # The keyword is kept and shown on the side page; nothing was fetched.
        page.locator("[data-ring] a.cn-monitor").click()
        page.wait_for_timeout(400)
        self.expect("typed keyword" in page.locator("dialog.cn-side").inner_text(), f"{label}: keyword not kept on the monitor")
        page.locator("dialog.cn-side button", has_text="Send test alert").click()
        page.wait_for_timeout(300)
        self.expect(
            "The demo sends nothing. The real Canary would send a test through Telegram now." in page.locator("dialog.cn-side").inner_text(),
            f"{label}: side-page test alert words",
        )
        page.locator("dialog.cn-side [data-close]").click()
        page.wait_for_timeout(300)
        # Send test alert on the Alerts page.
        page.locator(".cn-nav a", has_text="Alerts").click()
        page.wait_for_timeout(400)
        page.locator("button", has_text="Send test").first.click()
        page.wait_for_timeout(300)
        self.expect(
            "The demo sends nothing. The real Canary would send a test for API now." in page.locator("main").inner_text(),
            f"{label}: Alerts-page test alert words",
        )
        # And on an edit form.
        page.goto(self.base + "#/monitors/api/edit", wait_until="networkidle")
        page.wait_for_timeout(500)
        page.locator("button", has_text="Send test alert").click()
        page.wait_for_timeout(300)
        self.expect(
            "The demo sends nothing. The real Canary would send a test alert now." in page.locator("form.cn-form").inner_text(),
            f"{label}: edit-page test alert words",
        )
        # The demo hides the public status page link and the sign-out button.
        page.locator(".cn-nav a", has_text="Settings").click()
        page.wait_for_timeout(500)
        page.locator('input[name="vis"][value="status"]').click()
        page.locator("button", has_text="Save").first.click()
        page.wait_for_timeout(400)
        self.expect(not page.locator('a[href="/status"]').is_visible(), f"{label}: the status page link is visible in the demo")
        self.expect(not page.get_by_role("button", name="Sign out").is_visible(), f"{label}: the sign out button is visible in the demo")
        self.expect(not page.get_by_text("Import from Uptime Kuma").is_visible(), f"{label}: the importer is visible in Settings")
        self.expect(not page.get_by_role("link", name="Open the importer").is_visible(), f"{label}: the importer button is visible in Settings")
        page.locator(".cn-nav a", has_text="Monitors").click()
        page.wait_for_timeout(400)
        page.get_by_role("button", name="Open all").click()
        page.wait_for_timeout(250)
        page.locator("a[data-monitor]:visible").first.click()
        page.wait_for_timeout(600)
        self.expect(not page.locator(".cn-badge").is_visible(), f"{label}: the status badge section is visible in the demo")
        self.expect(not page.get_by_role("button", name="Copy badge").is_visible(), f"{label}: Copy badge is visible in the demo")
        page.locator("dialog.cn-side [data-close]").click()
        page.wait_for_timeout(300)
        page.locator(".cn-nav a", has_text="Settings").click()
        page.wait_for_timeout(400)

        # The CSP itself blocks a network fetch if anything ever tried one.
        probe = context.new_page()
        probe_requests: list[str] = []
        probe.on("request", lambda r: probe_requests.append(r.url))
        probe.goto(self.base, wait_until="networkidle")
        blocked = probe.evaluate(
            """async () => {
              try { await fetch('https://example.com/'); return false; }
              catch { return true; }
            }"""
        )
        self.expect(blocked, f"{label}: CSP did not block a network fetch")
        self.expect(all(url.startswith(self.base) for url in probe_requests), f"{label}: the blocked fetch reached the network: {probe_requests}")
        probe.close()
        # The Telegram token typed is never shown again or stored in plain text.
        storage = page.evaluate("localStorage.getItem('canary.demo.v1') || ''")
        self.expect("typed-invented-token-000000" not in storage, f"{label}: typed bot token was stored")
        self.expect("typed-invented-token-000000" not in page.content(), f"{label}: typed bot token is in the page")
        # The empty board hides the importer too.
        page.evaluate(
            """() => {
              const s = JSON.parse(localStorage.getItem('canary.demo.v1'));
              s.monitors = [];
              localStorage.setItem('canary.demo.v1', JSON.stringify(s));
            }"""
        )
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(500)
        page.locator(".cn-nav a", has_text="Monitors").click()
        page.wait_for_timeout(400)
        self.expect(page.locator(".cn-headline").inner_text() == "No monitors yet", f"{label}: the board did not empty")
        self.expect(not page.get_by_text("Import from Uptime Kuma").is_visible(), f"{label}: the importer is visible on the empty board")
        self.expect(not page.get_by_role("link", name="Import from Uptime Kuma").is_visible(), f"{label}: the importer button is visible on the empty board")
        if errors:
            self.problem(f"{label}: {errors}")
        context.close()

    # ------------------------------------------------------------ widths and motion

    def widths(self, browser) -> None:
        for width, height in ((320, 844), (390, 844), (768, 900), (1000, 900), (1440, 900)):
            for theme in ("dark", "light"):
                label = f"width {width} {theme}"
                context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
                page = context.new_page()
                errors, _ = self.watch(page, label)
                page.goto(f"{self.base}?theme={theme}", wait_until="networkidle")
                page.evaluate("localStorage.clear()")
                page.reload(wait_until="networkidle")
                page.wait_for_timeout(500)
                phone = width <= 720
                self.wait_guide(page, "1 of 5")
                self.check_layout(page, f"{label} step1", phone)
                self.reach(page, "4")
                page.wait_for_timeout(400)
                got = self.check_layout(page, f"{label} step4", phone)
                self.expect(got["guideTop"] >= 0 and got["guideBottom"] <= height + 1, f"{label}: guide not on screen at step 4")
                # On a phone the guide stays while the demo is on screen and rests at the demo's end past it.
                if phone:
                    page.evaluate("scrollTo(0, document.documentElement.scrollHeight)")
                    page.wait_for_timeout(300)
                    at_end = page.evaluate(
                        """() => {
                          const g = document.querySelector('.st-guide').getBoundingClientRect();
                          const d = document.querySelector('.st-demo').getBoundingClientRect();
                          return { guideBottom: g.bottom, demoBottom: d.bottom, innerHeight };
                        }"""
                    )
                    self.expect(at_end["guideBottom"] <= at_end["demoBottom"] + 1, f"{label}: guide rests past the demo: {at_end}")
                if errors:
                    self.problem(f"{label}: {errors}")
                context.close()

    def reduced_motion(self, browser) -> None:
        label = "reduced motion"
        context = browser.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
        page = context.new_page()
        errors, _ = self.watch(page, label)
        page.goto(self.base, wait_until="networkidle")
        page.evaluate("localStorage.clear()")
        page.reload(wait_until="networkidle")
        page.wait_for_timeout(500)
        first = page.locator(".cn-hero-bird svg, .cn-hero-bird svg").first.inner_html()
        page.wait_for_timeout(900)
        second = page.locator(".cn-hero-bird svg").first.inner_html()
        self.expect(first == second, f"{label}: the bird still moves with reduced motion")
        page.get_by_role("button", name="Start the tour").click()
        self.wait_guide(page, "Press “Add monitor”")
        page.wait_for_timeout(180)
        y1 = page.evaluate("scrollY")
        page.wait_for_timeout(500)
        y2 = page.evaluate("scrollY")
        self.expect(abs(y1 - y2) <= 1, f"{label}: scrolling was not instant ({y1} -> {y2})")
        if errors:
            self.problem(f"{label}: {errors}")
        context.close()

    # ------------------------------------------------------------ long names

    def long_names(self, browser) -> None:
        long_name = "A" * 200
        for width, height in ((320, 844), (390, 844)):
            label = f"long name {width}"
            context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
            page = context.new_page()
            errors, _ = self.watch(page, label)
            page.goto(self.base, wait_until="networkidle")
            page.evaluate("localStorage.clear()")
            page.reload(wait_until="networkidle")
            page.wait_for_timeout(400)
            page.get_by_role("button", name="Start the tour").click()
            self.wait_guide(page, "Press “Add monitor”")
            page.locator("[data-ring]").click()
            self.wait_guide(page, "We filled this in")
            page.wait_for_timeout(500)
            page.locator("#f-name").fill(long_name)
            page.locator("#f-url").fill("https://long-name.example.com/")
            page.locator("[data-ring]").click()
            self.wait_guide(page, "Waiting for the first check of")
            self.wait_guide(page, "is up", timeout=8000)
            page.wait_for_timeout(400)
            got = self.check_layout(page, f"{label} tour up", False)
            self.expect(got["wide"] <= 0, f"{label}: tour text widened the page")
            self.expect("…" in self.guide_text(page) and "A" * 41 not in self.guide_text(page), f"{label}: long name not shortened in the guide: {self.guide_text(page)}")
            # The board with the long name.
            page.get_by_role("button", name="Skip the tour").click()
            self.wait_guide(page, "That’s the tour")
            page.wait_for_timeout(400)
            self.expect(page.evaluate("document.documentElement.scrollWidth - innerWidth") <= 0, f"{label}: board widened the page")
            # The side page with the long name.
            page.locator("a[data-monitor]:visible", has_text="AAAA").first.click()
            page.wait_for_timeout(500)
            side = page.evaluate(
                """() => {
                  const d = document.querySelector('dialog.cn-side');
                  return d ? { sw: d.scrollWidth, cw: d.clientWidth, page: document.documentElement.scrollWidth - innerWidth } : null;
                }"""
            )
            self.expect(side is not None and side["sw"] <= side["cw"] and side["page"] <= 0, f"{label}: side page widened: {side}")
            page.locator("dialog.cn-side [data-close]").click()
            page.wait_for_timeout(300)
            # Step 4: the down sentence and the guide both carry the long name.
            page.get_by_role("button", name="Start over").click()
            self.wait_guide(page, "1 of 5")
            page.wait_for_timeout(400)
            page.get_by_role("button", name="Start the tour").click()
            self.wait_guide(page, "Press “Add monitor”")
            page.locator("[data-ring]").click()
            self.wait_guide(page, "We filled this in")
            page.wait_for_timeout(500)
            page.locator("#f-name").fill(long_name)
            page.locator("[data-ring]").click()
            self.wait_guide(page, "is up", timeout=8000)
            page.wait_for_timeout(300)
            page.get_by_role("button", name="Take it down").click()
            self.wait_guide(page, "failed two checks", timeout=10000)
            page.wait_for_timeout(500)
            got = self.check_layout(page, f"{label} tour down", False)
            self.expect(got["wide"] <= 0, f"{label}: step 4 widened the page")
            self.expect(page.locator(".cn-lead").first.evaluate("(e) => e.getBoundingClientRect().right <= innerWidth"), f"{label}: down sentence overflowed")
            self.expect("A" * 41 not in self.guide_text(page) and "…" in self.guide_text(page), f"{label}: step 4 guide did not shorten the name")
            page.get_by_role("button", name="Bring it back").click()
            self.wait_guide(page, "is back up", timeout=8000)
            page.wait_for_timeout(500)
            self.expect("A" * 41 not in self.guide_text(page), f"{label}: step 5 guide did not shorten the name")
            self.expect("A" * 41 not in page.locator(".st-msg").inner_text(), f"{label}: step 5 message did not shorten the name")
            ratio = page.evaluate("document.querySelector('.st-guide').getBoundingClientRect().height / innerHeight")
            self.expect(ratio <= 0.37, f"{label}: step 5 guide grew to {ratio:.0%} with a long name")
            if errors:
                self.problem(f"{label}: {errors}")
            context.close()

    # ------------------------------------------------------------ new pictures

    def new_pictures(self, browser) -> None:
        for width, height in ((1440, 900), (390, 844)):
            for theme in ("dark", "light"):
                label = f"picture {width} {theme}"
                context = browser.new_context(viewport={"width": width, "height": height}, reduced_motion="reduce")
                page = context.new_page()
                errors, _ = self.watch(page, label)
                page.goto(f"{self.base}?theme={theme}", wait_until="networkidle")
                page.evaluate("localStorage.clear()")
                page.reload(wait_until="networkidle")
                page.wait_for_timeout(500)
                self.reach(page, "4")
                page.wait_for_timeout(400)
                page.get_by_role("button", name="Pause it for 1 hour").click()
                page.wait_for_timeout(250)
                page.locator("dialog.cn-dialog button", has_text="Pause").click()
                self.wait_guide(page, "is paused")
                page.wait_for_timeout(450)
                self.check_layout(page, f"{label} step4 paused", width <= 720)
                if SHOTS_ENABLED:
                    page.screenshot(path=str(SHOTS / f"step4-paused-{theme}-{width}.png"))
                page.get_by_role("button", name="Skip the tour").click()
                self.wait_guide(page, "That’s the tour")
                page.get_by_role("link", name="Run your own").click()
                page.wait_for_timeout(450)
                page.locator("#run").scroll_into_view_if_needed()
                page.wait_for_timeout(300)
                if SHOTS_ENABLED:
                    page.screenshot(path=str(SHOTS / f"run-your-own-{theme}-{width}.png"))
                if errors:
                    self.problem(f"{label}: {errors}")
                context.close()

    # ------------------------------------------------------------ static checks

    def static_checks(self) -> None:
        index = (DIST / "index.html").read_text()
        css = (DIST / "site.css").read_text()
        headers = (DIST / "_headers").read_text()
        self.expect("https://YOUR-DOMAIN" not in index, "built index still has the YOUR-DOMAIN placeholder")
        self.expect('property="og:image" content="https://example.com/card.png"' in index, "og:image is not the built SITE_URL card")
        self.expect('property="og:url" content="https://example.com/"' in index, "og:url is not the built SITE_URL")
        self.expect('<link rel="canonical" href="https://example.com/" />' in index, "the built page has no canonical link")
        self.expect('name="twitter:card" content="summary_large_image"' in index, "twitter:card missing")
        self.expect('name="twitter:image:alt"' in index, "twitter:image:alt missing")
        self.expect("connect-src 'none'" in headers and "default-src 'none'" in headers, "_headers CSP is not strict")
        self.expect("unsafe-inline" not in headers, "_headers CSP still allows inline styles")
        self.expect(not list(DIST.rglob("*.wasm")), "a WASM file is in dist-site")
        for src in re.findall(r'<script[^>]+src="([^"]+)"', index):
            self.expect(not src.startswith("/") and "://" not in src, f"index has an absolute asset address: {src}")
        for tag in re.findall(r"<link[^>]+>", index):
            if 'rel="canonical"' in tag:
                continue
            match = re.search(r'href="([^"]+)"', tag)
            if match:
                src = match.group(1)
                self.expect(not src.startswith("/") and "://" not in src, f"index has an absolute asset address: {src}")
        for url in re.findall(r'url\(([^)]+)\)', css):
            u = url.strip().strip("\"'")
            self.expect(not u.startswith("/") and "://" not in u, f"site.css has an absolute address: {u}")
        self.expect("url(./fonts/Doto.woff2)" in css, "site.css font is not relative")
        for name in ("Doto.woff2", "Geist.woff2", "GeistMono.woff2", "Doto-OFL.txt", "Geist-OFL.txt", "GeistMono-OFL.txt"):
            self.expect((DIST / "fonts" / name).exists(), f"missing built font file {name}")
        for name in ("card.png", "third-party-notices.txt"):
            self.expect((DIST / name).exists(), f"missing built file {name}")
        # PNG dimensions of the link picture: 1200 x 630.
        png = (DIST / "card.png").read_bytes()
        w = int.from_bytes(png[16:20], "big")
        h = int.from_bytes(png[20:24], "big")
        self.expect((w, h) == (1200, 630), f"card.png is {w}x{h}, not 1200x630")
        # Nothing in the page sources fetches, sets cookies or uses storage unsafely.
        for file in ("main.tsx", "standin.ts", "tour.ts", "index.html"):
            text = (BASE_DIR / file).read_text()
            for banned in ("XMLHttpRequest", "WebSocket", "sendBeacon", "document.cookie", "navigator.send"):
                self.expect(banned not in text, f"site/{file} uses {banned}")
        # Size: the page opens fast on a phone.
        js = [p for p in (DIST / "assets").glob("*.js")]
        self.expect(len(js) == 1, f"expected one script, found {[p.name for p in js]}")
        if js:
            size = js[0].stat().st_size
            self.expect(size < 300_000, f"page script is large: {size} bytes")
            print(f"built page: script {size} bytes, stylesheet {(DIST / 'site.css').stat().st_size} bytes", flush=True)


def main() -> int:
    if not (DIST / "index.html").exists():
        print("dist-site is missing: run SITE_URL=https://example.com npm run build:site first", file=sys.stderr)
        return 2
    if not os.environ.get("VERIFY_URL") and os.getloadavg()[0] > 14:
        print(f"load is {os.getloadavg()[0]:.1f}, above 14: not starting a browser", file=sys.stderr)
        return 2

    SHOTS.mkdir(exist_ok=True)
    port = free_port()
    server = subprocess.Popen(["node", str(ROOT / "site" / "serve.mjs"), str(port)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    for _ in range(50):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                break
        except OSError:
            time.sleep(0.1)
    check = Checker()
    check.base = base + "/"
    try:
        check.static_checks()
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, chromium_sandbox=True)
            try:
                check.full_tour(browser, 1440, 900, "dark", True)
                check.full_tour(browser, 1440, 900, "light", True)
                check.full_tour(browser, 390, 844, "dark", True)
                check.full_tour(browser, 390, 844, "light", True)
                check.keyboard_tour(browser)
                check.history_strips(browser)
                check.history_nav(browser)
                check.new_tab_links(browser)
                check.prefill_keeps_typing(browser)
                check.says_who_filled(browser)
                check.step1_add(browser)
                check.off_path(browser)
                check.reloads(browser)
                check.storage(browser)
                check.no_network(browser)
                check.widths(browser)
                check.reduced_motion(browser)
                check.long_names(browser)
                check.new_pictures(browser)
            finally:
                browser.close()
    finally:
        server.terminate()
        try:
            server.wait(timeout=3)
        except subprocess.TimeoutExpired:
            server.kill()
    print(f"pictures in {SHOTS}")
    if check.problems:
        print(f"{len(check.problems)} problem(s)")
        return 1
    print("all checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
