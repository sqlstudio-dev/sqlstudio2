# Launch edit v2 at 30 fps, 120 BPM

Every scene starts on a bar line (2 s). Narration that runs long extends a scene by whole bars, so the generated score stays locked to the picture. Scene IDs, copy and capture coordinates live in `promo-videos/remotion/config/video.json`, `src/launch/features.ts` and `src/launch/StoryScenes.tsx`.

| Seconds | Scene | Picture | Voice (fallback take until new lines are approved) | Music |
|---|---|---|---|---|
| 0–4 | Hook | "Design. Query. Visualize. Migrate." each slams in on two beats over a moving glimpse of the real UI: relationship canvas, notebook, a chart that draws itself and the verified migration. | None | Build: kick, word-synced stabs, swell |
| 4–10 | Brand | White flash into a light field. The logo bursts with coloured rings, the wordmark rises and three product windows fan up. "The open-source database workspace." | `intro` (approved): "One workspace. Multiple databases. Meet SQLStudio." starts at 1 s so the drop lands first | Drop and shimmer |
| 10–16 | Scatter | Muted grey "before" state. Wireframe cards labelled Diagrams, Queries and Spreadsheets drift apart. "Your work, scattered." Then they converge into a light: "Bring it together." | `launch-problem` → fallback `problem` | Low, filtered pad and riser |
| 16–28 | Design (violet) | Iris opens from the light. A pull-back from the Sales domain reveals the 20-table model, with counters for 20 tables and 26 relationships. Recorded designer adds `dispatch_priority`, then the canvas shows it. Forward Engineer: "No errors found in 20 tables." | `launch-design` → `modeling` | Drop |
| 28–38 | Query (blue) | Recorded notebook runs a second query. Callout "Each result sits under its query." The camera follows down to the prompt. | `launch-query` → `editor` | Groove |
| 38–48 | Visualize (coral) | The time series draws behind a scan line, statistics close-up, then live read-only polling with the LIVE badge and a 5 s refresh. | `launch-visualize` → `visualization` | Lift with bell hook |
| 48–58 | Migrate (mint), **experimental** badge | Mapping `commerce_demo → commerce_copy`, then the recorded copy: confirm, 55/55 rows, every table count verified. Counters for 55 rows and 20/20 tables, plus a success chime. | `launch-migrate` → `migrations` | Groove |
| 58–64 | Roadmap, **planned** badge | Abstract constellation, no product UI. "Coming next: AI agents for your team's data." | `ai` (approved) | Breakdown, riser |
| 64–72 | Finale | Flash to light. Four colour tiles pop on the beat, collapse into chips, then logo, "Explore on GitHub" button, repository URL and approved connector list. | `outro` (approved) | Finale, resolving chord |

Transitions: hard cuts on the beat in the hook; white flash into the brand and finale; zoom into the scatter scene; iris into Design; diagonal wipes with a bright leading edge between features.

## Platform cuts

- **ProductLaunch60** (LinkedIn, square): drops Scatter and Roadmap. Exactly 60 s.
- **SocialMediaShort** (Instagram, vertical, 28 s): silent-first. Hook, Design, Query, Visualize and Finale, with feature beats compressed to 6 s.
- **WebsiteHero** (18 s, silent): Brand, Query, Visualize.
- **ProductLaunchV1**: the original 75 s edit, kept renderable for comparison.

The long-form showcases (Overview, Modeling, Migration, AI, Feature, Workflow) still use the original SceneCard look.

## Claims on screen

Every figure comes from the captured run: 20 tables, 26 relationships, 55 rows, 20/20 table counts passed, a 5 s polling refresh. The connector list matches messaging.md. Migration carries an experimental badge and AI a planned badge. No timing, safety, zero-downtime or rollback claims.
