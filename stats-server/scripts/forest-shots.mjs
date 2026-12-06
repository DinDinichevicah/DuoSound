import express from 'express';
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const fixture = JSON.parse(await readFile(path.join(root, 'fixtures/songs300.json'), 'utf8'));
const app = express();
app.use(express.static(path.join(root, 'public')));
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const address = server.address();
const base = `http://127.0.0.1:${address.port}`;
const out = path.resolve(root, 'artifacts/forest-shots');
const { mkdir } = await import('node:fs/promises');
await mkdir(out, { recursive: true });

let browser;
try {
  browser = await chromium.launch({ headless: true, args: ['--use-gl=swiftshader', '--enable-webgl'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  page.on('pageerror', error => { throw error; });

  async function renderShot(name, items) {
    const payload = JSON.stringify(items).replaceAll('<', '\\u003c');
    const html = `<!doctype html><html><body style="margin:0;background:#101522"><script>
      window.__items = ${payload};
      window.__forestReady = false;
      window.addEventListener('message', event => {
        if (event.data && event.data.type === 'ready') {
          document.querySelector('iframe').contentWindow.postMessage({type:'bulk',items:window.__items}, '*');
          window.__forestReady = true;
        }
      });
    <\\/script><iframe title="forest" src="${base}/forest3d.html?embed=1" style="width:1600px;height:1000px;border:0"></iframe></body></html>`;
    await page.setContent(html, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__forestReady === true, null, { timeout: 30000 });
    await page.waitForTimeout(items.length > 1 ? 2500 : 900);
    await page.screenshot({ path: path.join(out, name), animations: 'disabled' });
    console.log(`Saved ${name} (${items.length} trees)`);
  }

  for (const plays of [50, 300, 1000]) {
    for (const mood of ['energetic', 'sad', 'calm']) {
      await renderShot(`tree-${plays}-${mood}.png`, [{ name: `Fixture Song ${plays}`, plays, mood }]);
    }
  }
  await renderShot('forest-300.png', fixture);
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
