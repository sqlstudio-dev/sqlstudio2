// Optional production-browser workflow and benchmark. See doc/modeling-verification.md.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { chromium } = require('playwright');

async function workflow(page, output) {
  const button = name => page.getByRole('button', { name, exact: true });
  const screenshot = name => page.screenshot({ path: path.join(output, name + '.png') });
  async function clickEmptyCanvas() {
    const pane = page.locator('.react-flow__pane');
    const point = await pane.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      for (let y = 60; y < bounds.height - 30; y += 80) {
        for (let x = 60; x < bounds.width - 30; x += 80) {
          if (document.elementFromPoint(bounds.left + x, bounds.top + y) === element) return { x, y };
        }
      }
      throw new Error('No empty space on the diagram.');
    });
    await pane.click({ position: point });
  }
  await button('Database Modeling').click();
  await button('New Model').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Sales');
  await dialog.getByLabel('Target engine').selectOption('mysql');
  await dialog.getByLabel('Default schema').fill('sales');
  await button('Create model').click();
  for (const [name, x] of [['customers', 120], ['orders', 440]]) {
    await button('Add Table').click();
    await page.locator('.react-flow__pane').click({ position: { x, y: 180 } });
    await page.getByLabel('Table name', { exact: true }).fill(name);
    await page.getByLabel('Name of new column', { exact: true }).fill('id');
    await page.getByRole('checkbox', { name: /Primary key.*id/i }).check();
    if (name === 'customers') await screenshot('offline-designer');
    await button('Apply').click();
    await page.locator('.model-table-name').filter({ hasText: name }).waitFor();
  }
  await button('Add Relationship').click();
  for (const name of ['customers', 'orders']) await page.locator('.model-table-name').filter({ hasText: name }).click();
  await dialog.getByRole('button', { name: 'Create', exact: true }).waitFor();
  await screenshot('relationship-editor');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await button('Auto Arrange').click();
  await button('Arrange').click();
  await page.locator('.relationship-path').waitFor();
  await button('Relationship names').click();
  await button('Select').click();
  await button('Fit diagram').click();
  await page.waitForTimeout(300);
  await button('Save').click();
  await page.getByText('Saved', { exact: true }).waitFor();
  await screenshot('diagram');
  await button('Close').click();
  await page.locator('.model-card-open').waitFor();
  await screenshot('home');
  await page.locator('.model-card-open').click();
  await button('Edit orders').click();
  await page.getByRole('tab', { name: 'Foreign Keys' }).click();
  const pairs = page.getByRole('group', { name: 'Column pairs' });
  const originalViewport = page.viewportSize();
  for (const width of [2200, 1000, 860]) {
    await page.setViewportSize({ width, height: originalViewport.height });
    const mapped = await pairs.getByLabel('Referenced column 1').boundingBox();
    const remove = await pairs.getByRole('button', { name: 'Remove column pair 1' }).boundingBox();
    const onDelete = await page.getByLabel('On delete', { exact: true }).boundingBox();
    const panel = await page.locator('.model-center').boundingBox();
    assert.ok(mapped.y >= onDelete.y + onDelete.height, 'Column mappings must clear the action controls');
    assert.ok(mapped.x + mapped.width <= remove.x && remove.x + remove.width <= panel.x + panel.width,
      'Referenced column and remove button must both fit in the editor');
  }
  await page.setViewportSize(originalViewport);
  await page.getByLabel('Table name', { exact: true }).fill('purchases');
  await button('Apply').click();
  await button('Forward Engineer').click();
  async function download(buttonName) {
    const [download] = await Promise.all([page.waitForEvent('download'), button(buttonName).click()]);
    return fs.readFile(await download.path());
  }
  const sql = (await download('Download SQL')).toString();
  assert.match(sql, /CREATE TABLE[\s\S]*purchases/i);
  assert.match(sql, /FOREIGN KEY[\s\S]*REFERENCES[\s\S]*customers/i);
  await button('Close dialog').click();
  const edgePath = await page.locator('.relationship-path').getAttribute('d');
  for (const format of ['svg', 'png']) {
    await button('Export image').click();
    await dialog.getByLabel('Format').selectOption(format);
    if (format === 'png') {
      await dialog.getByLabel('Scale').selectOption('2');
      await dialog.getByLabel('Transparent background').check();
    }
    const data = await download('Download image');
    if (format === 'svg') {
      for (const name of ['purchases', 'customers', 'customers_id', edgePath, '<circle']) assert.ok(data.toString().includes(name), name);
      assert.ok(!data.toString().includes('foreignObject'));
    } else {
      assert.equal(data.readUInt32BE(), 0x89504e47);
      const pixels = await page.evaluate(async encoded => {
        const image = new Image();
        image.src = 'data:image/png;base64,' + encoded;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0);
        const rgba = context.getImageData(0, 0, image.width, image.height).data;
        return { corner: rgba[3], hasOpaquePixel: rgba.some((value, i) => i % 4 === 3 && value === 255) };
      }, data.toString('base64'));
      assert.deepEqual(pixels, { corner: 0, hasOpaquePixel: true });
    }
  }
  await button('Add Layer').click();
  await clickEmptyCanvas();
  await page.getByLabel('Title', { exact: true }).fill('Sales area');
  await button('Add Note').click();
  await clickEmptyCanvas();
  await page.getByLabel('Text', { exact: true }).fill('Line one\nLine <two>');
  const exportSvg = async (area, grid = false) => {
    await button('Export image').click();
    await dialog.getByLabel('Area').selectOption(area);
    if (grid) await dialog.getByLabel('Include grid').check();
    return (await download('Download image')).toString();
  };
  const selection = await exportSvg('selection');
  assert.match(selection, /Line &lt;two&gt;/);
  assert.ok(!selection.includes('purchases'));
  await page.locator('.model-table-name').filter({ hasText: 'purchases' }).click();
  await page.getByLabel('X', { exact: true }).fill('6000');
  const entire = await exportSvg('diagram', true);
  assert.ok(entire.includes('>purchases</text>') && entire.includes('Sales area') && entire.includes('<pattern'));
  const visible = await exportSvg('viewport');
  assert.ok(!visible.includes('>purchases</text>'));
  await button('Overview').click();
  await page.getByLabel('Add diagram').fill('Purchasing');
  await page.getByRole('region', { name: 'Diagrams' }).getByRole('button', { name: 'Add', exact: true }).click();
  await button('Purchasing').click();
  await button('Place purchases on the diagram').click();
  assert.equal(await page.locator('.react-flow__node-table').count(), 1);
  await button('Main diagram').click();
  await page.waitForFunction(() => document.querySelectorAll('.react-flow__node-table').length === 2);
  await button('Save').click();
  await page.getByText('Saved', { exact: true }).waitFor();
  await button('Overview').click();
  await Promise.all([page.waitForResponse(response => response.url().endsWith('/models/recovery') && response.status() === 200),
    page.getByLabel('Description').fill('Recovered draft')]);
  await page.reload();
  await button('Database Modeling').click();
  await button('Restore').click();
  await button('Overview').click();
  assert.equal(await page.getByLabel('Description').inputValue(), 'Recovered draft');
}

async function run() {
  const web = path.resolve(__dirname, '..');
  const backend = path.resolve(web, '../backend');
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'model-check-'));
  const output = path.join(scratch, 'screenshots');
  await fs.mkdir(output);
  console.log('Artifacts:', scratch);
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const api = 'http://127.0.0.1:' + port;
  const python = path.join(backend, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const { readApiCredential } = await import('../devCredential.js');
  const server = spawn(python, ['-m', 'uvicorn', 'app.main:app', '--port', String(port), '--no-proxy-headers', '--log-level', 'warning'], {
    cwd: backend, windowsHide: true, stdio: 'inherit', env: { ...process.env, ENDLESS_DATA_DIR: scratch,
      SQL_API_NO_CREDENTIAL: '0', ENDLESS_MODELING_FILE: path.join(scratch, 'state.json'),
      ENDLESS_MODELS_DIR: path.join(scratch, 'models'), ENDLESS_CONNECTIONS_FILE: path.join(scratch, 'connections.json') },
  });
  let browser, preview;
  try {
    let headers;
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw new Error('Isolated API failed to start.');
      const credential = await readApiCredential(scratch);
      if (credential) {
        const auth = { 'X-Endless-Credential': credential };
        if (await fetch(api + '/api/health', { headers: auth, redirect: 'error' }).then(r => r.ok, () => false)) {
          headers = auth;
          break;
        }
      }
      await delay(100);
    }
    if (!headers) throw new Error('Isolated API did not become ready.');
    preview = await (await import('vite')).preview({ root: web, preview: { host: '127.0.0.1', port: 0 } });
    browser = await chromium.launch({ executablePath: process.env.MODELING_BROWSER || undefined });
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 } });
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => console.error(error));
    const liveRequests = [];
    await page.route('**/api/**', async route => {
      const { pathname, search } = new URL(route.request().url());
      if (pathname.startsWith('/api/sessions')) { liveRequests.push(pathname); return route.abort(); }
      // The preview has a random port. Forward the test request to the isolated API as a same-origin request.
      const response = await route.fetch({ url: api + pathname + search, maxRedirects: 0,
        headers: { ...route.request().headers(), ...headers, origin: api, host: new URL(api).host } });
      await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
    });
    const origin = 'http://127.0.0.1:' + preview.httpServer.address().port;
    await page.goto(origin);
    try { await workflow(page, output); }
    catch (error) {
      console.error((await page.locator('body').innerText()).slice(-4000));
      throw error;
    }
    assert.deepEqual(liveRequests, []);
    console.log('Offline modeling workflow passed.');
    if (process.argv.includes('--benchmark')) await require('./modeling-benchmark.cjs')(page, api, origin, scratch, headers);
  } finally {
    await browser?.close();
    if (preview) await preview.close();
    server.kill();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
