# Production and verification record

Windows browser build on features/endless-editor at f283e630. The authoritative production project is at the Git root under marketing/. The shared application uses React/TypeScript and FastAPI with three native host implementations. This run exercised the shared browser UI on Windows.

### Runtime evidence

The demo initialized a private loopback MySQL 8.4.1 data directory and a temporary connection/model library. Its synthetic schema has 20 tables and 26 foreign keys. The native model passed the application's engineering endpoint with zero issues and a 7,174-character SQL script. Browser capture exercised the modeling canvas, locating orders, adding dispatch_priority in the offline table designer, navigation to shipments and forward SQL inspection.

The migration used two disposable profiles on that server. The real wizard mapped commerce_demo to commerce_copy, converted the plan, checked the target, created objects, analyzed and approved the copy, and executed it. The final result showed 55 copied rows, all 20 table counts passed and 14 deferred foreign-key groups succeeded. The driver timed out clicking an already-disabled Save button after capturing the completed copy. The count and constraint results were read from the application before that timeout. The earlier rehearsal stopped before target creation when it looked for the wrong schema label.

The editor executed queries over the same fixture. It displayed query history, stock totals, time series, statistics and read-only polling, and exercised chart image export. The source recordings are browser captures. Model and grid stills were captured at 2560×1440. Action clips were recorded at 1600×900. The polling stream had gray padding from fullscreen capture, which was trimmed to its 800×600 active region. Close-ups of the designer and migration wizard use crops of original application screenshots.

### Audio

The connected ElevenLabs service generated one take per English launch scene with the supplied English voice and eleven_multilingual_v2. Eight completed generations reported 749 credits total. Audio was downloaded locally and measured with ffprobe. The files are 44.1 kHz, 128 kb/s MP3. The resulting launch file contains AAC audio. The public example holds only non-secret settings. Commercial voice-plan rights require the producer's account records. The Polish and extended scene scripts are present. Unique extended scenes and Polish narration have no generated voice. Alternate English cuts reuse the available launch lines. The music registry includes the supplied Pixabay background track. The sound-effects registry is empty.

### Commands and results

Run from marketing/promo-videos/remotion unless another directory is named below. The capture machine used its installed Chromium headless shell for REMOTION_BROWSER. An initial Edge launch exited before rendering. Direct sandboxed tsx hit a Windows account lookup error; the approved local run completed.

| Command | Result |
|---|---|
| npm ci --offline --no-audit --no-fund | 246 packages installed from the locked graph. npm reported that esbuild's postinstall was blocked. The verified renderer ran with the installed platform binary. |
| npm run assets:prepare | 17 visual IDs and 8 narration clips. Prepared media is content-addressed. |
| npm run assets:validate -- --final --require-voice=en --scenes=intro,problem,modeling,migrations,editor,visualization,ai,outro | 26 prepared files and both license registries validated after the music fix. |
| npm run typecheck and npm test | Strict TypeScript passed; both timing regression tests passed. |
| npm run preview | Complete 2250-frame English review at 960×540. |
| npm run render:all | Ten registered cuts, each with a per-shot final coverage check. |
| npm run render:linkedin and npm run render:youtube -- --cut=FeatureDemo | Exact 60-second condensed and editor cuts using adjusted scene budgets. |
| npm run render:launch -- --lang=pl --format=uhd --still=480 | Polish 3840×2160 full-resolution still from the model relationship close-up. |
| ext/endless.editor/web: npm run build and npm test | Production build passed with a size warning; 319 frontend tests passed, one suite skipped. |
| ext/endless.editor/backend: .venv/Scripts/python -m unittest discover -s tests | 285 tests ran, 19 skipped. Opt-in external services and connectors were outside this test run. |

### Picture and sound review

The launch contact sheet samples each scene 0.4 seconds after its start, at its midpoint and 0.4 seconds before its end. The overview sheet also samples the dedicated modeling and migration sequences. Polish UHD, square and vertical frames were inspected for framing and captions. The browser notebooks, diagrams and results are genuine capture material. The AI graphic is labeled as planned. The complete launch master decoded through FFmpeg. Its 1920×1080 H.264 stream contains 2250 frames at 30 fps. A mono PCM check of the review mix measured a −5.09 dBFS sample peak and zero full-scale samples. Human real-time listening, account-specific license clearance and publishing approval remain open. No external publication took place.

[Launch frame sheet](previews/launch-contact-sheet.jpg) · [Overview frame sheet](previews/overview-contact-sheet.jpg) · [Capture checklist](storyboards/recording.md).

### Background music verification

The 60.395-second music bed loops beneath the existing English narration. Windows Zone.Identifier identifies pixabay.com as the referrer and the audio CDN as the download host. The registry records the source URL and SHA-256. The standalone MP3 is Git-ignored. Content ID registration is unknown. The updated 75-second preview measured -21.96, -23.64 and -31.38 dBFS RMS in one-second speech gaps starting at 32, 54 and 65 seconds. The last measurement verifies music after the loop point.

## Launch v2 redesign (2026-12-09)

Same checkout and captures as above; no new application captures. The new launch reuses the existing processed screenshots and recordings. Camera moves, highlights and the chart draw-on reveal are applied over unmodified captures. All on-screen figures come from the recorded run.

### Commands and results

Run from remotion with REMOTION_BROWSER set to the installed Playwright Chromium headless shell.

| Command | Result |
|---|---|
| npm run assets:prepare | 17 visuals with pixel sizes, 8 narration clips, 9 generated effects and 8 generated scores (4 scored cuts × 2 languages) |
| npm run assets:validate | 39 prepared files; both license registries passed |
| npm run typecheck and npm test | Strict TypeScript passed; 7 schedule tests passed, including bar locking, voice fallback, transition overlap, configuration validation and v1 preservation |
| npm run preview and preview:frames | 2160-frame half-scale review; scene stills in landscape, square and vertical |
| render:launch, render:linkedin, render:instagram, render:website | 2160, 1800, 840 and 540 frames; each passed the per-shot coverage check |
| preview:frames --cut=ProductLaunchV1 | The original edit renders unchanged; a launch-scene ID collision found here was fixed and is now covered by a test |

### Picture and sound review

Frames were decoded from the encoded masters during every recorded take. They confirm the designer types and applies `dispatch_priority`, the migration counts from 0 to 55/55, and verification fills in. One highlight that outlived a layout change in the migration recording was shortened. Measured launch mix: −3.25 dBFS sample peak with zero full-scale samples. The drops at 4 s and 16 s reach −15.9 dB RMS before the voice ducks the bed. A calibrated onset-autocorrelation estimate reads the score at 120 BPM and the original Pixabay bed at about 108 BPM. The earlier "71 BPM" reading came from an estimator bug.

### Open items

Nobody has listened in real time yet. That covers the generated score, effect levels and voice-over-score balance. The five new launch lines (525 characters) have not been generated, because no narration spend was approved, so the launch uses the approved v1 takes as stand-ins. Polish has no voice. The long-form showcases keep the original SceneCard style. No external publication took place.

[v2 frame sheet](previews/launch-v2-contact-sheet.jpg) · [v1 vs v2](previews/launch-v1-vs-v2.jpg) · [v2 storyboard](../campaigns/product-launch/storyboard.md)
