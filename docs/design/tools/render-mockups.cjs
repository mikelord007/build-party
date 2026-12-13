// Screenshots every docs/design/mockups/*.html at desktop and phone size.
// Run: node docs/design/tools/render-mockups.cjs   (see brand/_tools/_pw.cjs for how Playwright is found)
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loadPlaywright } = require('../../../apps/web/public/brand/_tools/_pw.cjs');

const DIR = path.resolve(__dirname, '../mockups');
(async () => {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch();
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.html'))) {
    const base = file.replace(/\.html$/, '');
    for (const [tag, viewport, scale] of [['desktop', { width: 1440, height: 900 }, 1], ['phone', { width: 390, height: 844 }, 2]]) {
      const page = await browser.newPage({ viewport, deviceScaleFactor: scale });
      await page.goto(pathToFileURL(path.join(DIR, file)).href);
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(DIR, `${base}-${tag}.png`) });
      await page.close();
      console.log('rendered', `${base}-${tag}.png`);
    }
  }
  await browser.close();
})();
