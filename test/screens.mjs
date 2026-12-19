// Screenshots of the PWA at phone size against a running bridge (local UI), for UI work.
//
//   node test/screens.mjs [target ...]      (reads TOKEN/PORT from ~/.config/tmux-agent-bridge/env)
//   OUT=/tmp/shots node test/screens.mjs agent:0 claude-rc:0
//
// Writes home.png and <target>.png (plus <target>-mid.png scrolled halfway up) to $OUT.
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const env = Object.fromEntries(
  fs.readFileSync(process.env.TAB_CONFIG || `${process.env.HOME}/.config/tmux-agent-bridge/env`, 'utf8')
    .split('\n').filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
);
const base = process.env.BRIDGE || `http://127.0.0.1:${env.PORT || 3000}`;
const out = process.env.OUT || 'shots';
const targets = process.argv.slice(2);
const width = Number(process.env.W || 390), height = Number(process.env.H || 844);
fs.mkdirSync(out, { recursive: true });

const chrome = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
await page.emulate({
  viewport: { width, height, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
});
if (process.env.THEME) await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: process.env.THEME }]);
page.on('pageerror', (e) => console.error('[pageerror]', e.message));
page.on('console', (m) => m.type() === 'error' && console.error('[console]', m.text()));

await page.goto(`${base}/#token=${env.TOKEN}`, { waitUntil: 'networkidle2' });
await page.waitForSelector('.agent', { timeout: 15000 });
await new Promise((r) => setTimeout(r, 1500));
await page.screenshot({ path: path.join(out, 'home.png') });
console.log('home.png');

for (const t of targets) {
  await page.evaluate(() => { history.replaceState(null, '', location.pathname); });
  await page.evaluate((t) => {
    const row = [...document.querySelectorAll('.agent')].find((r) => r.textContent.includes(t));
    if (!row) throw new Error(`no row for ${t}`);
    row.click();
  }, t);
  await new Promise((r) => setTimeout(r, 2500));
  const f = t.replace(/[^\w.-]/g, '_');
  await page.screenshot({ path: path.join(out, `${f}.png`) });
  await page.evaluate(() => { const term = document.querySelector('#term'); term.scrollTop = term.scrollHeight / 2; });
  await new Promise((r) => setTimeout(r, 400));
  await page.screenshot({ path: path.join(out, `${f}-mid.png`) });
  console.log(`${f}.png, ${f}-mid.png`);
  await page.evaluate(() => document.querySelector('#backBtn').click());
  await new Promise((r) => setTimeout(r, 800));
}
await browser.close();
