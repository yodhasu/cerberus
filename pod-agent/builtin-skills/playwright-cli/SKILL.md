---
name: playwright-cli
description: Prepackaged headless Chromium browser automation inside the workspace pod via `playwright-cli` (persistent sessions across heads) or Playwright Node API. Use for inspecting JS-rendered web apps, client portals, link previews, console/network errors, and verifying frontend UI changes with screenshots.
---

# Browser Automation (`playwright-cli` + Playwright)

Headless Chromium and `playwright-cli` are preinstalled in the workspace pod. Sessions persist across Bash calls and across Cerberus tier handovers until closed.

## When to use
- Inspecting JS-rendered web pages, client portals, or link previews where `curl` is insufficient.
- Checking browser console errors, failed network requests, or verifying local frontend builds (`localhost:PORT`).
- Taking screenshots (save inside `.cerberus/screenshots/` and inspect them with `Read`).

Do NOT use the browser when a direct DB, CLI, or API script is faster.

## Quick start (`playwright-cli`)

```bash
# Open a page (headless Chromium; --no-sandbox is preconfigured in container pods)
playwright-cli open https://example.com

# Inspect accessible DOM with element refs (e1, e2, ...)
playwright-cli snapshot
playwright-cli find "Sign in"

# Interact using refs from snapshot
playwright-cli fill e5 "query" --submit
playwright-cli click e12

# Debug console errors & network requests
playwright-cli console error
playwright-cli requests

# Save screenshot (then view it with Read)
mkdir -p .cerberus/screenshots
playwright-cli screenshot --filename=.cerberus/screenshots/page.png

# Save / restore auth state across sessions
playwright-cli state-save .cerberus/auth.json
playwright-cli state-load .cerberus/auth.json

# Always close when done to free memory
playwright-cli close
```

## Named persistent sessions
```bash
playwright-cli -s=portal open https://example.com --persistent
playwright-cli -s=portal snapshot
playwright-cli -s=portal close
```

## Programmatic scripts (`sandbox_run` / Node)
`playwright` is preinstalled globally (`NODE_PATH` configured in container pods):
```js
import { chromium } from 'playwright'
const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage()
await page.goto('https://example.com', { waitUntil: 'networkidle' })
await page.screenshot({ path: '.cerberus/screenshots/check.png' })
await browser.close()
```
