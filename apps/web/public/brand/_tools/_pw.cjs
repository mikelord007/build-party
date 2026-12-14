// Resolves Playwright without adding it as a dependency of this workspace.
// 1. plain require('playwright') (works when it is installed globally or hoisted)
// 2. PLAYWRIGHT_DIR=<folder that contains node_modules/playwright>
const path = require('node:path');
const { createRequire } = require('node:module');

function loadPlaywright() {
  try {
    return require('playwright');
  } catch (first) {
    const dir = process.env.PLAYWRIGHT_DIR;
    if (!dir) {
      throw new Error(
        "Cannot find 'playwright'. Install it where Node can resolve it, or set " +
          'PLAYWRIGHT_DIR to a folder that has node_modules/playwright.'
      );
    }
    const req = createRequire(path.join(path.resolve(dir), 'noop.js'));
    try {
      return req('playwright');
    } catch {
      // e.g. PLAYWRIGHT_DIR=apps/web, which has @playwright/test (it re-exports the browsers).
      return req('@playwright/test');
    }
  }
}

module.exports = { loadPlaywright };
