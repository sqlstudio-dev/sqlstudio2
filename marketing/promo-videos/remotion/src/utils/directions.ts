import type {Direction} from '../components/sceneTypes';
import {isLegacyScene, type LegacyScene, type SceneId} from './schedule';

const introDirection: Direction = {
  "label": [
    "OPEN-SOURCE DATABASE WORKSPACE",
    "ŚRODOWISKO BAZ DANYCH OPEN SOURCE"
  ],
  "title": [
    "One workspace.\nMultiple databases.",
    "Jedno środowisko.\nWiele baz danych."
  ],
  "art": "orbit",
  "mark": true
};

const problemDirection: Direction = {
  "label": [
    "THE WORKFLOW",
    "PRZEBIEG PRACY"
  ],
  "title": [
    "One order.\nScattered context.",
    "Jedno zamówienie.\nWiele kontekstów."
  ],
  "art": "split"
};

const solutionDirection: Direction = {
  "label": [
    "FROM MODEL TO INSIGHT",
    "OD MODELU DO WNIOSKÓW"
  ],
  "title": [
    "Follow the data.",
    "Podążaj za danymi."
  ],
  "art": "converge"
};

const editorDirection: Direction = {
  "label": [
    "ENDLESS EDITOR",
    "ENDLESS EDITOR"
  ],
  "title": [
    "Every query keeps\nits context.",
    "Zapytanie i wynik\nobok siebie."
  ],
  "shots": [
    {
      "at": 0,
      "label": [
        "Query history",
        "Historia zapytań"
      ],
      "assets": [
        "endless-editor",
        "editor-results"
      ]
    },
    {
      "at": 0.48,
      "label": [
        "Inline result",
        "Wynik w notatniku"
      ],
      "assets": [
        "query-results",
        "editor-results"
      ]
    }
  ]
};

const visualizationDirection: Direction = {
  "label": [
    "RESULT EXPLORER",
    "ANALIZA WYNIKÓW"
  ],
  "title": [
    "A different view\nof the same rows.",
    "Te same wiersze.\nInna perspektywa."
  ],
  "shots": [
    {
      "at": 0,
      "label": [
        "Time series",
        "Szeregi czasowe"
      ],
      "assets": [
        "time-series"
      ]
    },
    {
      "at": 0.38,
      "label": [
        "Statistics",
        "Statystyki"
      ],
      "assets": [
        "statistics"
      ]
    },
    {
      "at": 0.72,
      "motion": true,
      "label": [
        "Read-only polling",
        "Cykliczny odczyt"
      ],
      "assets": [
        "live-polling"
      ]
    }
  ]
};

const workflowDirection: Direction = {
  "label": [
    "DATABASE WORKFLOW",
    "PRACA Z BAZĄ"
  ],
  "title": [
    "From connection\nto result.",
    "Od połączenia\ndo wyniku."
  ],
  "shots": [
    {
      "at": 0,
      "label": [
        "Connection selection",
        "Wybór połączenia"
      ],
      "assets": [
        "connections"
      ]
    },
    {
      "at": 0.42,
      "label": [
        "Execute and inspect",
        "Uruchom i sprawdź"
      ],
      "assets": [
        "query-results",
        "editor-results"
      ]
    }
  ]
};

const modelingDirection: Direction = {
  "label": [
    "DATABASE MODELING",
    "MODELOWANIE BAZ DANYCH"
  ],
  "title": [
    "An order,\nin context.",
    "Zamówienie\nw kontekście."
  ],
  "shots": [
    {
      "at": 0,
      "label": [
        "Commerce & logistics · 20 tables",
        "Handel i logistyka · 20 tabel"
      ],
      "assets": [
        "database-modeling",
        "modeling-overview"
      ]
    },
    {
      "at": 0.25,
      "label": [
        "Customers → orders → payments",
        "Klienci → zamówienia → płatności"
      ],
      "assets": [
        "database-modeling",
        "modeling-relationships"
      ]
    },
    {
      "at": 7/12,
      "motion": true,
      "label": [
        "Editing the schema",
        "Edycja schematu"
      ],
      "assets": [
        "database-modeling",
        "schema-design",
        "modeling-edit"
      ]
    },
    {
      "at": 10/12,
      "label": [
        "The complete model",
        "Pełny model"
      ],
      "assets": [
        "database-modeling",
        "modeling-overview"
      ]
    }
  ]
};

const modelingSections = {
  'modeling-overview': {...modelingDirection, title: ["Five domains.\nOne model.","Pięć domen.\nJeden model."], shots: [{at: 0, label: ["Commerce & logistics","Handel i logistyka"], assets: ["modeling-overview"]}]},
  'modeling-relationships': {...modelingDirection, title: ["Follow an order.","Ślad zamówienia."], shots: [{at: 0, label: ["Customers · items · payments","Klienci · pozycje · płatności"], assets: ["modeling-relationships"]}]},
  'modeling-edit': {...modelingDirection, title: ["Edit the schema.","Edytuj schemat."], shots: [{at: 0, motion: true, label: ["Table designer","Projektant tabel"], assets: ["schema-design","modeling-edit"]}]},
  'modeling-fulfillment': {...modelingDirection, title: ["Beyond sales.","Od sprzedaży\ndo dostawy."], shots: [{at: 0, label: ["Inventory & fulfillment","Magazyn i realizacja"], assets: ["modeling-fulfillment"]}]},
  'modeling-ddl': {...modelingDirection, title: ["Inspect the DDL.","Sprawdź DDL."], shots: [{at: 0, label: ["MySQL schema script","Skrypt schematu MySQL"], assets: ["modeling-ddl"]}]},
} satisfies Partial<Record<LegacyScene, Direction>>;

const migrationsDirection: Direction = {
  "label": [
    "DATABASE MIGRATIONS · BRANCH PREVIEW",
    "MIGRACJE BAZ · WERSJA ROZWOJOWA"
  ],
  "title": [
    "Review the move.",
    "Zaplanuj migrację."
  ],
  "shots": [
    {
      "at": 0,
      "label": [
        "Schema and data",
        "Schemat i dane"
      ],
      "assets": [
        "migration-setup",
        "migration-overview"
      ]
    },
    {
      "at": 0.54,
      "motion": true,
      "label": [
        "Review and execution",
        "Przegląd i wykonanie"
      ],
      "assets": [
        "migration-execution"
      ]
    }
  ]
};

const migrationsSections = {
  'migrations-source': {...migrationsDirection, title: ["Choose the route.","Wybierz kierunek."], shots: [{at: 0, label: ["Schema and data","Schemat i dane"], assets: ["migration-setup","migration-overview"]}]},
  'migrations-mapping': {...migrationsDirection, title: ["Map the objects.","Mapuj obiekty."], shots: [{at: 0, label: ["Namespace mapping","Mapowanie schematów"], assets: ["migration-mapping"]}]},
  'migrations-review': {...migrationsDirection, title: ["Read the plan.","Sprawdź plan."], shots: [{at: 0, label: ["Creation plan","Plan tworzenia"], assets: ["migration-review"]}]},
  'migrations-transfer': {...migrationsDirection, title: ["Verify the copy.","Sprawdź kopię."], shots: [{at: 0, motion: true, label: ["Disposable transfer rehearsal","Próba na bazach testowych"], assets: ["migration-execution"]}]},
} satisfies Partial<Record<LegacyScene, Direction>>;

const aiDirection: Direction = {
  "label": [
    "AI ROADMAP",
    "PLANY ROZWOJU AI"
  ],
  "title": [
    "Questions across\ninternal data.",
    "Pytania o dane\nwewnętrzne."
  ],
  "art": "orbit",
  "roadmap": true
};

const outroDirection: Direction = {
  "label": [
    "OPEN SOURCE",
    "OPEN SOURCE"
  ],
  "title": [
    "Design. Query.\nVisualize. Migrate.",
    "Projektuj. Pytaj.\nWizualizuj. Migruj."
  ],
  "art": "converge",
  "mark": true,
  "link": true
};

export const directions: Record<LegacyScene, Direction> = {
  intro: introDirection,
  problem: problemDirection,
  solution: solutionDirection,
  editor: editorDirection,
  visualization: visualizationDirection,
  workflow: workflowDirection,
  ...modelingSections,
  modeling: modelingDirection,
  ...migrationsSections,
  migrations: migrationsDirection,
  ai: aiDirection,
  outro: outroDirection
};

/** SceneCard direction for an original scene; launch scenes have their own components. */
export function directionFor(scene: SceneId): Direction {
  if (!isLegacyScene(scene)) throw new Error('No SceneCard direction for ' + scene);
  return directions[scene];
}
