# Database Modeling verification

The browser check exercises the production React bundle, FastAPI file persistence, and the installed Python MySQL modeling plugin. It creates a temporary library and redirects browser API requests to that instance. Model files, screenshots and measurements go into the temporary directory printed by the runner. A database session request fails the check.

## Reproduce on Windows

From the repository root, with the documented frontend dependencies and backend virtual environment installed, run the following in PowerShell.

```powershell
Push-Location web
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
Pop-Location
Push-Location backend
.\.venv\Scripts\python.exe -m unittest discover -s tests
Pop-Location
```

The optional browser check uses Playwright 1.65.1 (Apache-2.0) and a Chromium browser. These commands install the test driver outside the application. Set `MODELING_BROWSER` to the installed browser executable.

```powershell
$browserTools = Join-Path $env:TEMP 'endless-model-browser-tools'
npm.cmd install --prefix $browserTools playwright@1.65.1
$env:NODE_PATH = Join-Path $browserTools 'node_modules'
$env:MODELING_BROWSER = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
node web/checks/modeling-browser.cjs --benchmark
```

Omit `--benchmark` for the functional workflow alone. The driver creates two tables offline, configures a foreign key, arranges the diagram, saves, closes, reopens and edits the model. It checks the downloaded SQL, the exported relationship path and column text, diagram annotations, offscreen and selected objects, a second diagram sharing a table, and recovery after a browser reload.

The frontend suite covers component and reducer behavior with mocked API calls. The backend suite covers model files, validation and plugin SQL generation. The ten opt-in live database tests were skipped. The browser check used an offline MySQL target. Live MySQL and SQL Server execution and native webview downloads were outside this verification run.

Typechecking and the production build passed. Vitest passed 202 tests across 17 files. Python unittest passed 105 tests in addition to the ten skips. The web package declares no lint script.

## Browser measurements

One production run in headless Microsoft Edge 158.0.4370.45 on Windows build 26300, AMD Ryzen 9 7950X3D, 32 logical processors, 127 GiB reported RAM, at 1680 × 1000. Each model starts on a 20-column grid. The root has a primary key and each other table has a primary key and a foreign key to its parent in a balanced binary tree. Every node and edge is mounted.

| Tables | Relationships | Open and render | Arrange and redraw | Zoom response |
|---:|---:|---:|---:|---:|
| 50 | 49 | 90 ms | 59 ms | 27 ms |
| 100 | 99 | 131 ms | 63 ms | 26 ms |
| 500 | 499 | 599 ms | 466 ms | 33 ms |
| 1,000 | 999 | 1,791 ms | 1,608 ms | 109 ms |

Open timing runs from clicking the model card through creation of all relationship paths and two animation frames. Arrange timing includes layout, state updates and redraw through the first updated position and two frames. Zoom timing measures the first visible camera change after pressing Zoom In, after the arrange animation settles. These are elapsed interaction times for a single run. At 1,000 tables the user can expect a noticeable pause while opening or rearranging a graph of this shape.

## Implementation and compatibility

Diagrams reference shared table definitions by ID. Save and model-file export snapshot each diagram’s camera. The version 1 file format and Python plugin API continue to work with existing models. In-memory indexes support lookup by table ID and by schema and table name.

Image export reads the mounted React Flow canvas, measures text with DOM ranges, and emits standalone SVG shapes and text. PNG uses the same SVG and the browser’s canvas encoder. Export follows current diagram visibility, including collapsed cards and hidden layers. PNG size limits are documented in the README. Available image formats are SVG and PNG. The project has no PDF export facility.

The application still uses React Flow 12.12.1 (MIT) and its existing React and icon dependencies. This milestone adds no runtime package, plugin contract or third-party diagram implementation.

The change set updates the modeling UI, model state and routing, two existing test suites and the README. New files include the SVG/PNG exporter and dialog, per-model recovery and viewport helpers, two browser verification scripts, this guide and four screenshots. All application changes are in the shared web frontend.

## Screenshots

Captured during the offline browser workflow.

| Modeling home | Diagram |
|---|---|
| ![Modeling home with the saved Sales model](modeling-screenshots/home.png) | ![Sales diagram with customers and orders](modeling-screenshots/diagram.png) |
| **Relationship editor** | **Offline table designer** |
| ![Foreign key configuration between orders and customers](modeling-screenshots/relationship-editor.png) | ![Creating the customers table offline](modeling-screenshots/offline-designer.png) |
