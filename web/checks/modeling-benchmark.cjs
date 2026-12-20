const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

/** Reuse the two-table workflow's real plugin definitions to make a balanced, connected tree with N-1 keys. */
function graph(sample, size) {
  const document = structuredClone(sample);
  const schema = document.schemas[0];
  const child = schema.tables.find(table => table.definition.foreignKeys.length);
  const parent = schema.tables.find(table => !table.definition.foreignKeys.length);
  const name = i => 'entity_' + i;
  document.model.name = 'Graph ' + size;
  document.model.id = 'benchmark-' + size;
  document.diagrams = [{ ...document.diagrams[0], viewport: { x: 0, y: 0, zoom: 1 } }];
  schema.tables = Array.from({ length: size }, (_, i) => {
    const table = structuredClone(i ? child : parent);
    table.id = 'table-' + i;
    table.definition.name = name(i);
    const ids = new Map(table.definition.columns.map(column => [column.id, column.id + '-' + i]));
    for (const column of table.definition.columns) column.id = ids.get(column.id);
    for (const index of table.definition.indexes) {
      index.id += '-' + i;
      for (const field of index.columns) field.columnId = ids.get(field.columnId);
    }
    for (const key of table.definition.foreignKeys) {
      key.id = 'key-' + i;
      key.name = 'fk_' + i;
      key.referencedTable = name(Math.floor((i - 1) / 2));
      for (const pair of key.columns) pair.columnId = ids.get(pair.columnId);
    }
    return table;
  });
  document.diagrams[0].placements = schema.tables.map((table, i) => ({
    id: 'placement-' + i, objectId: table.id, kind: 'table', x: (i % 20) * 280, y: Math.floor(i / 20) * 140,
  }));
  return document;
}

module.exports = async function benchmark(page, api, origin, scratch, headers) {
  const sample = JSON.parse(await fs.readFile(path.join(scratch, 'models', 'Sales.sqlmodel'), 'utf8'));
  const rows = [];
  for (const size of [50, 100, 500, 1000]) {
    const response = await fetch(api + '/api/models/import', { method: 'POST', redirect: 'error', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: graph(sample, size) }) });
    if (!response.ok) throw new Error(await response.text());
    await page.evaluate(() => localStorage.clear());
    await page.goto(origin);
    await page.getByRole('button', { name: 'Database Modeling', exact: true }).click();
    const card = page.getByRole('article', { name: 'Graph ' + size }).locator('.model-card-open');
    await card.waitFor();
    const start = await card.evaluate(button => { const time = performance.now(); button.click(); return time; });
    await page.waitForFunction(count => document.querySelectorAll('.relationship-path').length === count - 1, size, { timeout: 90000 });
    const painted = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())))));
    const openMs = Math.round(await painted() - start);
    const second = page.locator('[data-id="placement-1"].react-flow__node');
    const before = await second.evaluate(node => node.style.transform);
    await page.getByRole('button', { name: 'Auto Arrange', exact: true }).click();
    const layoutStart = await page.getByRole('button', { name: 'Arrange', exact: true }).evaluate(button => {
      const time = performance.now(); button.click(); return time;
    });
    await page.waitForFunction(value => document.querySelector('[data-id="placement-1"].react-flow__node').style.transform !== value, before);
    const arrangeMs = Math.round(await painted() - layoutStart);
    // Auto Arrange also fits the viewport in a delayed 200 ms animation. Measure a separate zoom interaction.
    await page.waitForTimeout(500);
    const viewport = page.locator('.react-flow__viewport');
    const camera = await viewport.evaluate(el => el.style.transform);
    const zoomStart = await page.locator('.react-flow__controls-zoomin').evaluate(button => { const time = performance.now(); button.click(); return time; });
    await page.waitForFunction(value => document.querySelector('.react-flow__viewport').style.transform !== value, camera);
    rows.push({ tables: size, edges: size - 1, openMs, arrangeMs, zoomResponseMs: Math.round(await painted() - zoomStart) });
    console.log(rows.at(-1));
  }
  const results = { cpu: os.cpus()[0].model, logicalCpus: os.cpus().length, ramGiB: Math.round(os.totalmem() / 2 ** 30),
    os: os.type() + ' ' + os.release(), browser: page.context().browser().version(), viewport: page.viewportSize(), rows };
  await fs.writeFile(path.join(scratch, 'benchmark.json'), JSON.stringify(results, null, 2));
};
