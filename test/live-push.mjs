// Live Web Push check with a real desktop Chrome and a real push service (FCM):
// the app (served by the local bridge) adds a relay machine, turns notifications on,
// is closed, then an agent on that machine hits a prompt and a system notification
// must appear.
//
//   CDP=http://127.0.0.1:9222 APP=http://127.0.0.1:3000 RELAY_URL=… RELAY_KEY=… PAIR_SECRET=… \
//     TRIGGER="tmux -L tabtest send-keys -t t:0 'run echo hi with Bash' Enter" node test/live-push.mjs
import puppeteer from 'puppeteer-core';
import { execSync } from 'node:child_process';

const { CDP = 'http://127.0.0.1:9222', APP = 'http://127.0.0.1:3000', RELAY_URL, RELAY_KEY = '', PAIR_SECRET, TRIGGER } = process.env;
const t0 = Date.now();
const log = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.connect({ browserURL: CDP, defaultViewport: { width: 390, height: 800 } });
const origin = new URL(APP).origin;
await browser.defaultBrowserContext().overridePermissions(origin, ['notifications']);

let page = await browser.newPage();
await page.goto(APP);
await page.evaluate((m) => {
  localStorage.clear();
  localStorage.setItem('machines', JSON.stringify([m]));
}, { id: 'pushtest', name: 'box2', relay: RELAY_URL, secret: PAIR_SECRET, key: RELAY_KEY });
// start from no subscription
await page.evaluate(async () => {
  const reg = await navigator.serviceWorker.ready;
  await (await reg.pushManager.getSubscription())?.unsubscribe();
  for (const n of await reg.getNotifications()) n.close();
});
await page.reload();
await page.waitForFunction(() => document.querySelector('#homeList')?.textContent.includes('box2'), { timeout: 20000 });
await sleep(1500); // machine online
log('app open, machine listed');

await page.evaluate(() => document.querySelector('[data-act="notify"]').click());
await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('also when the app is closed'), { timeout: 20000 });
const endpoint = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.endpoint);
log(`subscribed: ${new URL(endpoint).host}`);

await page.evaluate(() => document.querySelector('[data-act="testpush"]').click());
await page.waitForFunction(() => /test sent|push failed|no phone/.test(document.querySelector('#toast')?.textContent), { timeout: 20000 });
log(`test push: ${await page.$eval('#toast', (e) => e.textContent)}`);
await sleep(3000);
await page.evaluate(async () => { for (const n of await (await navigator.serviceWorker.ready).getNotifications()) n.close(); });

await page.close();
log('app closed');
execSync(TRIGGER, { stdio: 'inherit' });
log('triggered the agent');

// look for the notification from a fresh page (the app itself stays closed: about:blank on the same origin's SW scope isn't needed)
page = await browser.newPage();
await page.goto(`${APP}/manifest.webmanifest`);
let found = null;
for (let i = 0; i < 60 && !found; i++) {
  await sleep(1000);
  found = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const ns = reg ? await reg.getNotifications() : [];
    const n = ns.find((x) => x.tag !== 'test');
    return n ? { title: n.title, body: n.body, tag: n.tag } : null;
  });
}
await page.close();
browser.disconnect();
if (!found) { log('NO notification'); process.exit(1); }
log(`notification: "${found.title}" / "${found.body}" (tag ${found.tag})`);
