// Optional: drives the built page in headless Chromium. Not part of the build.
//   npm i --no-save playwright-core && npx vite preview &   then   node scripts/ui-check.mjs [url] [screenshot dir]
// Uses the Chromium that Playwright keeps in ~/.cache/ms-playwright (revision 1248 here; adjust the path for another).
import { chromium } from 'playwright-core';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
const dir = `${homedir()}/.cache/ms-playwright/chromium_headless_shell-1248`;
const sub = readdirSync(dir).find((d) => d.startsWith('chrome'));
const browser = await chromium.launch({ executablePath: `${dir}/${sub}/chrome-headless-shell` });
const base = process.argv[2] ?? 'http://localhost:4173/';
const shots = process.argv[3];
for (const scheme of ['light', 'dark']) {
  const page = await browser.newPage({ colorScheme: scheme, viewport: { width: 1200, height: 900 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
  page.on('pageerror', (e) => errors.push('pageerror ' + e.message.slice(0, 300)));
  await page.goto(base, { waitUntil: 'networkidle' });
  console.log(`[${scheme}] title:`, await page.title(), '| h1:', await page.textContent('h1'), '| tabs:', (await page.locator('[role=tab]').allTextContents()).join(' / '));
  console.log(`[${scheme}] footer:`, await page.textContent('footer'));
  console.log(`[${scheme}] body bg:`, await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
  if (shots) await page.screenshot({ path: `${shots}/owner-${scheme}.png`, fullPage: true });
  if (scheme === 'light') {
    // owner: connect without a wallet -> sentence
    await page.getByRole('button', { name: 'Connect wallet' }).click();
    await page.waitForSelector('.status.error');
    console.log('owner connect without wallet ->', await page.locator('.status.error').first().textContent());
    // owner: bad purse address
    await page.fill('input[aria-label="Purse address"]', '0x123'); await page.getByRole('button', { name: 'Load', exact: true }).click();
    console.log('bad purse address ->', await page.locator('.pursebar .status.error').first().textContent());
    // agent tab: burner
    await page.getByRole('tab', { name: 'Agent' }).click();
    await page.getByRole('button', { name: 'Use a burner key in this browser' }).click();
    await page.waitForSelector('text=burner key in this browser tab');
    await page.waitForSelector('text=tBNB');
    const facts = await page.locator('[role=tabpanel]:not([hidden]) .facts').innerText();
    console.log('agent burner facts ->', facts.replace(/\n+/g, ' | ').replace(/0x[0-9a-fA-F]{40}/g, '0x<burner address>'));
    console.log('burner key in sessionStorage:', await page.evaluate(() => /^"0x[0-9a-f]{64}"$/.test(sessionStorage.getItem('agentpurse.burner') ?? '')), '| in localStorage:', await page.evaluate(() => JSON.stringify(Object.keys(localStorage))));
    await page.fill('input[placeholder="25.00"]', '1.2345678'); await page.locator('[role=tabpanel]:not([hidden]) input.wide').fill('0x000000000000000000000000000000000000dEaD');
    await page.getByRole('button', { name: 'Encrypt and pay' }).click();
    await page.waitForSelector('[role=tabpanel]:not([hidden]) .status.error');
    console.log('agent pay without purse ->', await page.locator('[role=tabpanel]:not([hidden]) .status.error').first().textContent());
    if (shots) await page.screenshot({ path: `${shots}/agent-${scheme}.png`, fullPage: true });
    // chain tab
    await page.getByRole('tab', { name: 'What the chain sees' }).click();
    await page.waitForSelector('[role=tabpanel]:not([hidden]) table tbody tr', { timeout: 30000 });
    const rows = page.locator('[role=tabpanel]:not([hidden]) table tbody tr');
    console.log('chain tab token transfer rows:', await rows.count(), '| first row:', (await rows.first().innerText()).replace(/\s+/g, ' '));
    if (shots) await page.screenshot({ path: `${shots}/chain-${scheme}.png`, fullPage: true });
    // encryption self-check in the browser bundle
    await page.locator('summary', { hasText: 'Check the encryption path' }).click();
    await page.getByRole('button', { name: 'Run the check' }).click();
    await page.waitForSelector('.how .status.ok, .how .status.error', { timeout: 120000 });
    console.log('browser encryption check ->', await page.locator('.how .status').textContent());
    console.log('crossOriginIsolated:', await page.evaluate(() => globalThis.crossOriginIsolated));
  }
  console.log(`[${scheme}] console errors:`, errors.length ? errors : 'none');
  await page.close();
}

// A stand-in wallet on the wrong network that declines every transaction: connect, network switch, refusal sentence.
{
  const page = await browser.newPage();
  await page.addInitScript(() => {
    let chain = '0x1';
    const calls = [];
    window.__calls = calls;
    window.ethereum = {
      on() {}, removeListener() {},
      async request({ method, params }) {
        calls.push(method);
        if (method === 'eth_requestAccounts' || method === 'eth_accounts') return ['0x00000000000000000000000000000000000a11ce'];
        if (method === 'eth_chainId') return chain;
        if (method === 'wallet_switchEthereumChain') { if (calls.filter((c) => c === method).length === 1) throw Object.assign(new Error('Unrecognized chain'), { code: 4902 }); chain = params[0].chainId; return null; }
        if (method === 'wallet_addEthereumChain') { chain = params[0].chainId; return null; }
        if (method === 'eth_sendTransaction') throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
        throw Object.assign(new Error('unsupported ' + method), { code: 4200 });
      },
    };
  });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Connect wallet' }).click();
  await page.waitForSelector('.status.ok');
  console.log('mock wallet connect ->', await page.locator('.status.ok').first().textContent(), '| wallet calls:', (await page.evaluate(() => window.__calls)).join(', '));
  await page.getByRole('button', { name: 'Deploy purse' }).click();
  await page.waitForSelector('details .status.error');
  console.log('mock wallet declines deploy ->', await page.locator('details .status.error').first().textContent());
  await page.close();
}
await browser.close();
