# SQLStudio film studio

Requires Node ≥22.12. This project was tested with Node 24.17, TypeScript 5.9.3, React 19.2.8 and matching Remotion 4.0.549 packages. From this directory run `npm ci`, `npm run assets:prepare`, then `npm run studio`. Remotion uses its platform FFmpeg binaries. Set REMOTION_BROWSER to an installed Chromium headless shell for offline rendering. FFMPEG_PATH and FFPROBE_PATH override the encoder and probe.

| Task | Command |
|---|---|
| Stage approved footage, screenshots, music, effects and voice by content hash | `npm run assets:prepare` |
| Process a raw MP4 without its audio or metadata | `npm run assets:prepare -- --process=connections.mp4` |
| Verify files, durations, hashes and license entries | `npm run assets:validate` |
| Validate English launch takes | `npm run assets:validate -- --require-voice=en --scenes=intro,problem,modeling,migrations,editor,visualization,ai,outro` |
| Check types and timing regressions | `npm run typecheck` and `npm test` |
| Complete half-scale review | `npm run preview` |
| Review stills for every scene from one bundle | `npm run preview:frames -- --cut=ProductLaunch --format=square --at=0.25,0.6,0.92` |
| Inspect frame 480 or a Polish vertical preview | `npm run preview -- --still=480` or `npm run preview -- --lang=pl --format=vertical` |
| Master selected composition | `npm run render:launch`, `render:overview`, `render:modeling`, `render:migrations`, `render:short` |
| Platform master | `npm run render:youtube`, `render:linkedin`, `render:instagram`, `render:website` |
| All registered compositions, excluding the preserved v1 launch | `npm run render:all` |
| The original v1 launch, for comparison | `npm run render:youtube -- --cut=ProductLaunchV1` |
| UHD or alternate cut | `npm run render:launch -- --format=uhd` or `npm run render:youtube -- --cut=DatabaseWorkflow` |

Each abbreviated script name in the table takes the same `npm run` prefix. Supported format overrides are landscape (1920×1080), uhd (3840×2160), square (1080×1080) and vertical (1080×1920). All use 30 fps. Master exports use H.264, yuv420p and AAC when audio is present. Files go to ../output/{platform}; review media goes to ../previews.

Scene durations, cuts and mix values live in config/video.json. Launch cut entries can set `voice` (narration keys in preference order, or `null` for silence), `voiceAt`, `transition` (cut, fade, flash, zoom, iris or wipe) and `music` (the score section mood). Cuts listed under `scores` are beat-locked: every scene lasts a whole number of bars. Bilingual copy is in ../narration/scripts. The editor uses src/utils/directions.ts to resolve shot IDs, select localized headings and flag required movement. If an action clip ends, a real still can hold the remaining frames. Preview identifies missing captures. Master rendering checks every shot before encoding. The approved English tracks may extend shorter alternate cuts so words finish naturally.

### Launch scenes

The v2 launch, LinkedIn, Instagram and website cuts use src/launch. Feature scenes are data in src/launch/features.ts. Each one holds real captures, camera keyframes (a normalised focus point and zoom over a cover fit) and highlight rectangles in capture coordinates, which were measured on gridded frames. The camera crossfades between takes and freezes a recording on its last frame if a take outlasts it. The story scenes are in src/launch/StoryScenes.tsx, and sound cues are derived in src/launch/cues.ts. Brand colours come from ../../branding/colors.json (`vivid`, `features`). The original SceneCard scenes still drive the long-form showcases and ProductLaunchV1. Launch scene IDs may never reuse an original scene name, and the schedule module refuses to load if one does.

### Generated score and effects

`assets:prepare` composes an original 120 BPM score for each scored cut and language from that cut's measured timeline. Drops, risers and crashes land on scene boundaries. It also synthesizes the interface effects (whoosh, swipe, pop, tick, chime, hit, shimmer, swell). The generators are scripts/audio/*.ts: deterministic, dependency-free, and made with no samples or third-party audio. Output is cached in .cache/audio by source and plan hash, then staged by content hash. A licensed file in ../sound-effects with the same stem replaces a generated effect. To use a licensed library track instead of the score, remove the cut from `scores`. The film then loops the active bed from ../music.

### Voice and audio rights

Copy .env.example to .env and configure voice IDs. The default script generates English. After explicit spend approval, run `npm run narration:generate:en -- --scene=editor --approve-cost`. Polish uses `npm run narration:generate:pl -- --scene=editor --approve-cost`. Omitting the scene selects every script in that language, including standalone showcases. `--force` requests a new take. A take is cached by text, voice, model, format and speech settings. Asset preparation measures duration with ffprobe. SceneCard scenes use the same text for captions. Launch scenes show headlines instead of captions, and use the first approved take in each scene's `voice` list, so earlier takes stand in until new lines are generated. The timeline extends if needed. Frame-based envelopes fade the music around speech. The render works with an empty audio library.

Record rights in ../music/licenses.json and ../sound-effects/licenses.json. Supply the title, author, source and license URLs, confirmed commercial use, attribution decision and text if required, date, Content ID status, and certificate filename if available. Configure one active music bed. Sound cues match file stems such as logo-reveal and whoosh-soft. Retain the source license separately and confirm standalone redistribution rights before adding audio binaries to Git. Large recordings, generated footage, private credentials and licensed sound are excluded from Git. Local reproduction of masters requires the media library. Git LFS is optional and has not been configured.

[Remotion documentation](https://www.remotion.dev/docs/) · [ElevenLabs speech API](https://elevenlabs.io/docs/api-reference/text-to-speech/convert) · [Remotion licensing](https://www.remotion.dev/license).
