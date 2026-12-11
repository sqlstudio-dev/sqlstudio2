# SQLStudio — AI Marketing & Video Production

## 1. Prompt for Codex

Copy the following prompt into Codex running from the root of the SQLStudio repository.

---

Act as a senior motion designer, creative director, marketing specialist, React engineer and Remotion expert. Build an independent, reusable marketing and promotional video production framework for SQLStudio, an open-source cross-platform database workspace, originating as a fork of MySQL Workbench.

Repository: https://github.com/sqlstudio-dev/sqlstudio

Endless Editor implementation reference: https://github.com/sqlstudio-dev/sqlstudio/issues/33

Use the checked-out branch as the source of truth. Discover the actual Endless Editor branch name rather than assuming it. Do not switch branches or overwrite local changes without approval.

### Discovery and constraints

- Inspect the repository, documentation, UI, branding and existing assets before implementation.
- Classify features as implemented, experimental or planned. Verify claims against the actual application; never present planned AI functionality as shipped.
- Do not change application functionality, dependencies or build processes. Keep marketing infrastructure independent.
- Read existing AGENTS.md instructions before editing; create marketing/AGENTS.md for scoped guidance. Work autonomously, document assumptions, and continue independent tasks when assets or credentials are missing. Never publish externally without approval.

### Directory structure

Create the following structure at the repository root. Preserve existing files and use `.gitkeep` where empty directories need to be tracked.

```text
marketing/
  README.md
  AGENTS.md
  branding/
    logos/
    fonts/
    colors.json
    brand-guidelines.md
  screenshots/
    raw/
    processed/
    website/
  banners/
    website/
    linkedin/
    youtube/
  social-media/
    linkedin/
    instagram/
    facebook/
    youtube/
  campaigns/
    product-launch/
      README.md
      strategy.md
      messaging.md
      storyboard.md
  promo-videos/
    README.md
    recordings/
      raw/
      processed/
    narration/
      scripts/
      en/
      pl/
    music/
      licenses.json
    sound-effects/
      licenses.json
    storyboards/
    previews/
    output/
      youtube/
      linkedin/
      instagram/
      website/
    remotion/
      package.json
      tsconfig.json
      remotion.config.ts
      .env.example
      .gitignore
      README.md
      public/
      config/
        product.json
        theme.json
        video.json
      scripts/
        prepare-assets.ts
        validate-assets.ts
        generate-narration.ts
        render-all.ts
      src/
        index.ts
        Root.tsx
        components/
        animations/
        transitions/
        hooks/
        utils/
        scenes/
          Intro.tsx
          Problem.tsx
          Solution.tsx
          ProductDemo.tsx
          AIShowcase.tsx
          FeatureShowcase.tsx
          DatabaseWorkflow.tsx
          DatabaseModeling.tsx
          DatabaseMigration.tsx
          Outro.tsx
        compositions/
          ProductLaunch.tsx
          ProductOverview.tsx
          AIShowcase.tsx
          FeatureDemo.tsx
          ModelingShowcase.tsx
          MigrationShowcase.tsx
          SocialMediaShort.tsx
```

### Technology and creative direction

Use React, strict TypeScript, Remotion, Node.js, FFmpeg, Screen Studio recordings and the official ElevenLabs API. Select compatible stable dependencies and document versions. Use deterministic frame-based animations, reusable components, transitions and centralized JSON configuration. Avoid browser timers and uncontrolled CSS animations.

Aim for premium product-launch motion design inspired by Apple, Linear, Vercel, Raycast and Adobe: animated typography, smooth spring animations, cinematic zoom and pan, subtle gradients, UI framing, cursor highlighting, animated SQL syntax, query-result transitions, time-series traces and subtle data-flow diagrams. Avoid generic slideshows, excessive effects and fabricated UI. Reuse existing SQLStudio branding.

### Video specifications

Default: English, optional Polish, 30 FPS, H.264 MP4. Support 1920x1080 and 3840x2160 landscape, 1080x1080 square and 1080x1920 vertical. Adapt layouts to each aspect ratio rather than cropping.

Prepare compositions for Product Launch (60–90s), Product Overview (120–180s), AI Showcase (30–60s), Editor Demo (60s), Database Workflow (60s), Social Ad (15–30s) and Website Hero (10–20s). Also prepare dedicated Database Modeling and Database Migration showcases (30–60s each). Initially prioritize a polished 75-second launch video, with an optional condensed 60-second cut.

### Product positioning and feature verification

Target developers, database engineers, data engineers and technical teams. Position SQLStudio as an open-source workspace for querying, exploring, visualizing, modeling and migrating databases across supported engines. Verify the React/TypeScript frontend, FastAPI backend and native desktop hosts against the repository. The Endless Editor issue documents a continuous SQL notebook, inline results, time-series charts, statistics, polling and connectors for MySQL/MariaDB, PostgreSQL and QuestDB. Treat these as candidates for verification, not blanket release claims. Distinguish implemented code, verified runtime behavior and released functionality. Do not imply support for every database, native streaming, or verified operation on every OS. AI agents operating on internal data are planned unless the current code and runtime tests establish otherwise. Do not imply affiliation with Oracle or MySQL. Check upstream licensing and branding requirements.

### New product pillars: Database Modeling and Migrations

Treat database modeling and migrations as major new SQLStudio capabilities, not secondary roadmap items. Inspect their implementation, UI, documentation and tests to establish actual availability and supported engines.

- Database Modeling: demonstrate the actual visual schema designer, tables, columns, relationships, ER diagrams and schema editing wherever verified. Show the transition from a conceptual model to a database schema if supported. Verify forward/reverse engineering and DDL generation before advertising them.
- Database Migrations: establish whether the implementation supports schema migrations, data migrations, cross-engine migration or a combination. Demonstrate the real source/target selection, mapping, migration planning, execution, progress and validation only where supported. Verify schema diff, SQL generation, rollback and type conversion before making claims.
- Use disposable local databases and synthetic data for migration demonstrations. Never run destructive operations against production systems. Do not promise zero downtime, lossless migration or universal compatibility without evidence.
- Give both capabilities dedicated scenes, feature cards, screenshots, narration in English and Polish, and standalone showcase compositions. Mark experimental or unreleased capabilities accurately.
- Suggested positioning: “Design. Query. Visualize. Migrate.” and “From database design to data insights.”

### Complex database modeling demonstration — enterprise commerce and logistics

Do not use a trivial two-table example. Build a realistic, synthetic enterprise commerce and logistics schema with approximately 20 tables, grouped into five visually distinct domains (use actual designer capabilities, not fabricated UI):

| Domain | Tables |
|---|---|
| Customers | customers, addresses, customer_addresses |
| Catalog | products, categories, product_categories, suppliers, product_suppliers |
| Sales | orders, order_items, payments, invoices, invoice_items |
| Inventory | warehouses, inventory, stock_movements |
| Fulfillment | shipments, shipment_items, returns, return_items |

Include primary and foreign keys, composite keys for junction tables, one-to-many and many-to-many relationships, optional relationships, unique constraints, indexes and appropriate data types. Examples: orders → order_items → products; products ↔ categories through product_categories; products ↔ warehouses through inventory; orders → shipments → shipment_items; returns → return_items → order_items. Use realistic names and consistent referential integrity. Include synthetic sample records for subsequent query and migration demonstrations.

Create reproducible demo assets under `marketing/promo-videos/demo-data/modeling/`: schema SQL for a verified supported engine, seed SQL, a native SQLStudio model file if supported, and README instructions for loading or reconstructing the model. Validate the schema against a disposable database. Do not modify the main application merely to create marketing assets.

Recording and motion direction:
- Start with a readable full-schema overview showing the complexity and organization of the model.
- Smoothly zoom into the sales domain; select orders and highlight its relationships to order_items, customers and payments.
- Demonstrate a real editing action: add a table or column, create a foreign-key relationship, and inspect its properties, where supported.
- Pan to inventory and fulfillment to reveal cross-domain relationships; demonstrate actual layout or navigation controls if available.
- Show generated DDL or reverse engineering only if verified, then zoom out to the completed model.
- Use real screen recordings or screenshots from SQLStudio. Remotion may animate camera framing and explanatory overlays, but must not simulate nonexistent designer features.
- Keep table names readable in close-ups; do not attempt to show every column at once. Capture at 1440p or 4K where possible.
- Use the same schema for the migration showcase when supported, so viewers see a coherent design-to-migration workflow.

For the 12-second launch scene, use a 3-second overview, 4-second relationship close-up, 3-second real editing action and 2-second final overview. For the dedicated 45–60-second ModelingShowcase, show the full workflow at a comfortable pace, including DDL generation if verified. Prepare English and Polish narration. Suggested English line: “Design complex database schemas, explore relationships, and bring your data architecture into focus.”

If a modeling operation is unavailable, document it and adapt the demonstration to verified features. Never present an externally generated ERD as a working SQLStudio feature.

### Launch storyboard

| Time | Scene | Direction |
|---|---|---|
| 0–5s | Intro | SQLStudio logo reveal; One workspace. Multiple databases. |
| 5–10s | Problem | Fragmented database workflows. |
| 10–22s | Database Modeling | Complex 20-table commerce and logistics ERD; overview, relationship close-up and real editing action. |
| 22–34s | Database Migrations | Real migration workflow with disposable source and target databases. |
| 34–44s | Endless Editor | Continuous SQL notebook, history and inline results. |
| 44–56s | Data visualization and live data | Time-series charts, statistics and read-only polling. |
| 56–68s | AI roadmap | Clearly labeled upcoming AI agents unless verified as available. |
| 68–75s | Outro | Design. Query. Visualize. Migrate. Logo and verified repository link. |

### Recordings and assets

Prepare a recording checklist for startup, connection selection, SQL execution, notebook history, inline results, charts, statistics, polling, chart export, database modeling, schema relationships and migration workflows. Specify resolution, duration, application state, interaction, target scene and camera movement. Use synthetic demo data and local test databases; never expose credentials, internal hostnames, production records or customer data. Preserve raw recordings; use FFmpeg for processed copies. Reuse actual screenshots and logos. Missing assets must be clearly marked in previews and reported; never fabricate product functionality.

Implement asset preparation and validation for Remotion's public directory. Avoid unnecessary media duplication. Ignore secrets, caches, large recordings and generated output in Git as appropriate. Do not introduce Git LFS without documenting the decision. Do not redistribute stock audio as standalone files in a public repository unless its license permits it.

### ElevenLabs and audio

Use official API with configurable English and Polish voice IDs, model and speech settings. Generate separate narration files per scene, cache by text and voice configuration, detect actual audio durations and synchronize captions and animation. Support regeneration of individual scenes and silent previews without credentials. Never commit secrets. Provide `.env.example`.

Support optional licensed background music and sound effects, fades, narration ducking and sensible mixing. Validate license metadata in `music/licenses.json` and `sound-effects/licenses.json`. Missing audio must not block preview rendering. Do not download or use assets with unclear commercial rights.

### Configuration

Store product, theme and video configuration in JSON. Include name, repository URL, optional verified website, tagline, verified features and their status, scene timing, language, aspect ratio, FPS and audio options. Keep branding centralized. Adjust scene lengths to actual narration when necessary.

### Automation

Implement these npm scripts in `marketing/promo-videos/remotion/`:

```bash
npm run studio
npm run assets:prepare
npm run assets:validate
npm run narration:generate
npm run narration:generate:en
npm run narration:generate:pl
npm run preview
npm run render:launch
npm run render:overview
npm run render:modeling
npm run render:migrations
npm run render:short
npm run render:youtube
npm run render:linkedin
npm run render:instagram
npm run render:website
npm run render:all
```

Place generated videos in the appropriate platform output directories. Document commands and any required flags.

### Documentation and QA

Document positioning, target audience, messaging, verified advantages, branding, recording instructions, production workflow, publishing formats, launch campaign and asset licensing.

Execute phases: discovery, infrastructure, creative design, implementation, audio integration, asset integration, QA, final rendering. Render preview frames and a complete preview video. Inspect representative frames from the beginning, middle and end of each scene. Check typography, safe areas, transitions, aspect ratios, narration synchronization, audio levels, missing assets, product claims and secret exposure. Verify the main application is unaffected. Compilation alone is not sufficient.

Deliver the directory structure, independent Remotion project, reusable animations, configuration, launch composition, ElevenLabs integration, English and Polish scripts, recording checklist, asset scripts, storyboards, previews, final MP4 if assets are available, platform configurations, README and a report of missing assets, assumptions and unresolved issues. Start with repository discovery and an implementation plan, then implement. Run type checks, tests and rendering commands, inspect actual output, and report exact commands, results, blockers and changed files. Respect sandbox and approval boundaries; request approval for network access or paid API calls when required. Never claim a render succeeded without checking the output.

---

## 2. Instrukcja uruchomienia

Zapisz ten plik jako `marketing_ai.md` w głównym katalogu SQLStudio. Uruchom `codex` i przekaż polecenie: `Read marketing_ai.md, follow the English implementation prompt in section 1 and use the remaining sections as operational guidance. Inspect the repository first, then implement and verify the marketing framework.` Agent powinien utworzyć niezależny projekt. Jeśli inicjalizujesz Remotion ręcznie, użyj `npx create-video@latest` i wybierz szablon Blank; nie nadpisuj istniejącego projektu.

Po implementacji:

```bash
cd marketing/promo-videos/remotion
npm install
npm run studio
```

Dokumentacja: https://www.remotion.dev/docs/

## 3. Screen Studio — nagrania aplikacji

https://screen.studio/ — macOS. Alternatywa na Windows/Linux: https://obsproject.com/.

Nagrywaj rzeczywisty interfejs w 1440p lub 4K, 30/60 FPS. Umieść oryginały w `marketing/promo-videos/recordings/raw/`.

| Plik | Zawartość | Orientacyjny czas |
|---|---|---|
| connections.mp4 | Wybór połączenia z bazą testową | 5s |
| endless-editor.mp4 | Notebook SQL i historia zapytań | 10s |
| query-results.mp4 | Zapytanie i wyniki inline | 8s |
| time-series.mp4 | Wykresy time-series, zoom i pan | 10s |
| statistics.mp4 | Statystyki danych | 5s |
| live-polling.mp4 | Odświeżanie zapytań read-only | 10s |
| chart-export.mp4 | Eksport wykresu | 5s |
| database-modeling.mp4 | Zlozony model commerce/logistics: 20 tabel, relacje, zoom i rzeczywista edycja | 12s |
| schema-design.mp4 | Edycja schematu i generowanie DDL, jeśli dostępne | 8s |
| migration-setup.mp4 | Konfiguracja migracji na testowych bazach | 8s |
| migration-execution.mp4 | Wykonanie migracji i weryfikacja wyników, jeśli dostępne | 12s |

Nagrywaj tylko dostępne funkcje. Usuń z widoku prywatne dane i powiadomienia.

## 4. ElevenLabs — lektor

https://elevenlabs.io/ — utwórz klucz API i wybierz głosy. Skopiuj `.env.example` do `.env` w projekcie Remotion.

```dotenv
ELEVENLABS_API_KEY=
ELEVENLABS_VOICE_ID_EN=
ELEVENLABS_VOICE_ID_PL=
ELEVENLABS_MODEL_ID=
```

```bash
npm run narration:generate:en
npm run narration:generate:pl
```

Nie publikuj klucza. Sprawdź warunki komercyjnego wykorzystania głosu i planu ElevenLabs. Agent powinien sprawdzić aktualną dokumentację SDK przed implementacją.

## 5. Darmowa muzyka i efekty

| Serwis | Adres | Uwagi |
|---|---|---|
| Pixabay Music | https://pixabay.com/music/ | Pierwszy wybór; sprawdź licencję i Content ID |
| Pixabay Sound Effects | https://pixabay.com/sound-effects/ | Efekty UI i przejść |
| Mixkit | https://mixkit.co/free-stock-music/ | Sprawdź licencję danego typu zasobu |
| YouTube Audio Library | https://www.youtube.com/audiolibrary | Sprawdź atrybucję i zakres wykorzystania |
| Uppbeat | https://uppbeat.io/ | Sprawdź ograniczenia darmowego planu |
| Freesound | https://freesound.org/ | Preferuj CC0; unikaj NC w reklamie |

Szukaj instrumentalnej muzyki: technology corporate, minimal electronic, innovation, ambient technology, cinematic technology. Preferowany rytm 100–120 BPM, bez wokalu, stopniowo rosnąca dynamika. Wystarczy jeden utwór na reklamę 75 sekund (lub skróconą wersję 60 sekund).

- https://pixabay.com/music/search/technology%20corporate/
- https://pixabay.com/music/search/minimal%20electronic/
- https://pixabay.com/music/search/cinematic%20technology/

Zapisz muzykę w `marketing/promo-videos/music/`, a efekty w `marketing/promo-videos/sound-effects/`.

| Plik efektu | Zastosowanie |
|---|---|
| whoosh-soft.mp3 | Przejścia |
| click.mp3 | Interakcje UI |
| impact.mp3 | Logo |
| rise.mp3 | Prezentacja AI |
| success.mp3 | Zakończenie operacji |
| data-pulse.mp3 | Aktualizacja wykresu |
| typing-soft.mp3 | Wpisywanie SQL |
| logo-reveal.mp3 | Intro/outro |

### Rejestr licencji

Utwórz osobny `licenses.json` w obu katalogach audio. Początkowa zawartość: `{"assets": []}`. Poniższy wpis jest szablonem, nie potwierdzeniem licencji konkretnego pliku:

```json
{
  "assets": [
    {
      "file": "technology-ambient.mp3",
      "title": "Original track title",
      "author": "Original author",
      "source": "Pixabay",
      "sourceUrl": "TRACK_URL",
      "license": "Pixabay Content License",
      "licenseUrl": "https://pixabay.com/service/license-summary/",
      "commercialUse": null,
      "attributionRequired": null,
      "downloadedAt": "YYYY-MM-DD",
      "contentIdRegistered": null,
      "licenseCertificate": null
    }
  ]
}
```

Uzupełnij rzeczywiste wartości po sprawdzeniu licencji. Zachowaj certyfikat, jeśli dostępny, adres utworu, autora i datę pobrania. Content ID może zgłosić roszczenie nawet przy legalnym wykorzystaniu. Darmowa licencja nie musi pozwalać na dystrybucję samodzielnych plików audio w repozytorium. Nie zweryfikowano aktualnych warunków konkretnych utworów.

### Audio ducking — wartości początkowe

| Źródło | Remotion volume |
|---|---:|
| Narrator | 1.0 |
| Muzyka podczas narracji | 0.10–0.15 |
| Muzyka bez narracji | 0.35–0.50 |
| Przejścia | 0.15–0.25 |
| Logo | 0.30 |
| UI | 0.10 |

Implementuj płynne ściszanie muzyki na podstawie przedziałów narracji. To względne wartości startowe, nie docelowe poziomy głośności; odsłuchaj miks i sprawdź clipping.

## 6. Renderowanie

```bash
npm run assets:prepare
npm run assets:validate
npm run preview
npm run render:launch
npm run render:all
```

Alternatywnie, jeśli kompozycja została zarejestrowana pod ID `ProductLaunch`:

```bash
npx remotion studio
npx remotion still ProductLaunch ../previews/launch.png
npx remotion render ProductLaunch ../output/youtube/sqlstudio-promo.mp4
npx remotion render ProductLaunch ../output/youtube/sqlstudio-promo-4k.mp4 --scale=2
```

Nazwy kompozycji i skrypty npm są wymaganiami do implementacji przez Codex, nie istniejącymi potwierdzonymi poleceniami projektu.

## 7. Checklista przed publikacją

- [ ] Zweryfikowane funkcje i komunikaty marketingowe.
- [ ] Prawdziwe nagrania UI, bez danych prywatnych.
- [ ] Brak placeholderów w finalnej reklamie.
- [ ] Licencje muzyki, efektów, fontów i narracji sprawdzone.
- [ ] Rejestry licencji i dowody pobrania uzupełnione.
- [ ] Narracja, napisy i animacje zsynchronizowane.
- [ ] Muzyka nie zagłusza lektora; brak clippingu.
- [ ] Sprawdzone kadry i bezpieczne marginesy dla każdego formatu.
- [ ] Poprawny adres repozytorium i logo.
- [ ] Brak sekretów i nieuprawnionych zasobów w Git.
- [ ] Główna aplikacja buduje się niezależnie.
- [ ] Obejrzany cały finalny MP4 przed publikacją.

## 8. Opcjonalnie: Herdr

Podziel zadania na role: Orchestrator (plan i integracja), Creative Director (storyboard), Motion Designer (animacje), React Engineer (architektura), Audio Engineer (narracja i miks), QA Engineer (kontrola), Rendering Engineer (render i optymalizacja). Ustal właścicieli plików i kolejność integracji, aby uniknąć konfliktów. Nie zakładaj, że agenci automatycznie rozpoczną pracę bez konfiguracji orkiestracji.
