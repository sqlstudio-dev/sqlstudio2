import { sqlApi } from '../api/sqlApi';
import type { MetadataItems } from '../models/metadata';
import type { ModelDocument, ModelSchema, ModelTable } from '../models/modeling';
import type { TablePlacement } from './diagram';
import { arrangeDiagram, DEFAULT_LAYOUT } from './layout';

export interface SourceTable { schema: string; name: string }
type ListKind = 'schemas' | 'tables';
const PAGE_SIZE = 200;
const MAX_CATALOG_ITEMS = 20_000;

export async function listSourceObjects<K extends ListKind>(sessionId: string, kind: K, signal: AbortSignal,
  schema?: string): Promise<MetadataItems[K][]> {
  const items: MetadataItems[K][] = [];
  for (;;) {
    signal.throwIfAborted();
    const page = await sqlApi.metadata(sessionId, { kind, schema, offset: items.length, limit: PAGE_SIZE }, signal);
    if (page.type === 'error') throw new Error(page.error.message);
    items.push(...page.items);
    if (!page.hasMore) return items;
    if (!page.items.length || items.length >= MAX_CATALOG_ITEMS) {
      throw new Error('The catalog list is too large or could not be paged.');
    }
  }
}

export interface ReversePreview { document: ModelDocument; warnings: string[] }

export async function readModelFromSource({ sessionId, tables, name, engine, version, signal, onProgress }: {
  sessionId: string; tables: SourceTable[]; name: string; engine: string; version: string;
  signal: AbortSignal; onProgress: (completed: number) => void;
}): Promise<ReversePreview> {
  const warnings: string[] = [];
  const schemas = new Map<string, ModelSchema>();
  const tablesRead: ModelTable[] = [];
  const newId = () => crypto.randomUUID();
  for (const [index, table] of tables.entries()) {
    signal.throwIfAborted();
    const label = `${table.schema}.${table.name}`;
    const result = await sqlApi.tableDefinition(sessionId, table.schema, table.name, signal);
    signal.throwIfAborted();
    if (result.type === 'error') {
      warnings.push(`${label} was skipped. ${result.error.message}`);
    } else {
      const definition = result.definition;
      const schema = schemas.get(definition.schema) ?? { id: newId(), name: definition.schema, tables: [] };
      const item = { id: newId(), definition };
      schema.tables.push(item);
      schemas.set(schema.name, schema);
      tablesRead.push(item);
      const notes = definition.origin?.notes;
      if (Array.isArray(notes)) {
        for (const note of notes) {
          if (typeof note === 'string') warnings.push(`${label} — ${note}`);
        }
      }
      if (definition.columns.some((column) => !column.typeId)) warnings.push(`${label} has column types the plugin could not map.`);
    }
    onProgress(index + 1);
  }
  if (!tablesRead.length) throw new Error(warnings[0] ?? 'No tables could be read from the database.');

  for (const { definition } of tablesRead) {
    for (const key of definition.foreignKeys) {
      const schema = key.referencedSchema || definition.schema;
      if (!schemas.get(schema)?.tables.some((table) => table.definition.name === key.referencedTable)) {
        warnings.push(`${definition.schema}.${definition.name} references ${schema}.${key.referencedTable}, which is outside the import. The foreign key is retained for review.`);
      }
    }
  }

  const timestamp = new Date().toISOString();
  const placements = tablesRead.map((table, index) => ({
    id: newId(), kind: 'table', objectId: table.id, x: (index % 5) * 280, y: Math.floor(index / 5) * 200,
    width: null, color: null, collapsed: false, locked: false,
  } satisfies TablePlacement));
  const diagram = { id: newId(), name: 'Main diagram', placements, viewport: { x: 0, y: 0, zoom: 1 } };
  const model: ModelDocument = {
    format: 'endless.sqlmodel', version: 1, schemas: [...schemas.values()], diagrams: [diagram],
    model: {
      id: newId(), name, description: '', author: '', engine: { plugin: engine, version },
      defaultSchema: tablesRead[0].definition.schema, settings: {}, createdAt: timestamp, modifiedAt: timestamp, revision: 0,
    },
  };
  const sizes = new Map(placements.map((placement, index) => [placement.id, {
    width: 260, height: 54 + tablesRead[index].definition.columns.length * 22,
  }]));
  const arranged = arrangeDiagram(model, diagram.id, sizes, DEFAULT_LAYOUT, null);
  return { document: 'document' in arranged ? arranged.document : model, warnings };
}
