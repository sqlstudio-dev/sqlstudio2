import { modelsApi } from '../api/modelsApi';
import type { ModelDocument, ModelEngineeringResult, ModelIssue } from '../models/modeling';
import type { TableDesignerCapabilities } from '../models/tableDesigner';
import type { ModelingActions } from '../modeling/ModelingContext';
import { tablePlacements } from '../modeling/diagram';
import { applyModelOperations, modelChanges, type ProposalDefaults } from '../modeling/modelProposal';
import { bounded, ReadError, type AgentTarget, type Outdated, type Prepared } from './targets';
import { encodedSize, toolLimits, type JsonObject } from './tools';

/** Detailed tables fit this budget; the rest of a large model is listed by id and name only. */
const DETAIL_BYTES = 30000;
const LIST_BYTES = 40000;
const PLACEMENTS = 300;

function tableContext(definition: ModelDocument['schemas'][number]['tables'][number]['definition'], id: string): JsonObject {
  return {
    id, name: definition.name, ...(definition.comment && { comment: bounded(definition.comment, 300) }),
    columns: definition.columns.map(column => ({
      id: column.id, name: column.name, typeId: column.typeId, ...(Object.keys(column.params).length && { params: column.params }),
      ...(column.primaryKey && { primaryKey: true }), ...(column.notNull && { notNull: true }),
      ...(column.default.kind !== 'none' && { defaultValue: { kind: column.default.kind, value: bounded(column.default.value, 200) } }),
    })),
    indexes: definition.indexes.map(index => ({ name: index.name, unique: index.unique, columns: index.columns.map(part => part.columnId) })),
    foreignKeys: definition.foreignKeys.map(key => ({ id: key.id, name: key.name, referencedSchema: key.referencedSchema, referencedTable: key.referencedTable,
      columns: key.columns.map(pair => ({ columnId: pair.columnId, referencedColumn: pair.referencedColumn })), onDelete: key.onDelete, onUpdate: key.onUpdate })),
  };
}

/** The model as an agent sees it: selected tables first, in full while they fit, then the rest by name only. */
function modelContext(document: ModelDocument, view: { diagramId: string; selected: string[] } | null): JsonObject {
  const diagram = document.diagrams.find(item => item.id === view?.diagramId) ?? document.diagrams[0];
  const placements = diagram ? tablePlacements(diagram) : [];
  const selectedTables = new Set(placements.filter(item => view?.selected.includes(item.id)).map(item => item.objectId));
  const tables = document.schemas.flatMap(schema => schema.tables.map(table => ({ schema, table })))
    .sort((a, b) => Number(selectedTables.has(b.table.id)) - Number(selectedTables.has(a.table.id)));
  const detailed = new Map<string, JsonObject[]>();
  const listed = new Map<string, JsonObject[]>();
  let size = 0;
  let omitted = 0;
  for (const { schema, table } of tables) {
    const full = tableContext(table.definition, table.id);
    const cost = encodedSize(full);
    if (size + cost <= DETAIL_BYTES) {
      detailed.set(schema.id, [...detailed.get(schema.id) ?? [], full]);
      size += cost;
    } else if (size + 120 <= LIST_BYTES) {
      listed.set(schema.id, [...listed.get(schema.id) ?? [], { id: table.id, name: table.definition.name }]);
      size += encodedSize({ id: table.id, name: table.definition.name });
    } else omitted += 1;
  }
  return {
    model: { name: document.model.name, engine: document.model.engine.plugin, version: document.model.engine.version, defaultSchema: document.model.defaultSchema },
    schemas: document.schemas.map(schema => ({ id: schema.id, name: schema.name, tables: detailed.get(schema.id) ?? [],
      ...(listed.has(schema.id) && { otherTables: listed.get(schema.id)! }) })),
    diagrams: document.diagrams.map(item => ({ id: item.id, name: item.name, active: item.id === diagram?.id })),
    activeDiagram: diagram ? { id: diagram.id, placements: placements.slice(0, PLACEMENTS).map(item => ({ tableId: item.objectId, x: item.x, y: item.y })) } : null,
    selectedTableIds: [...selectedTables],
    truncated: omitted > 0 || listed.size > 0 || placements.length > PLACEMENTS,
    ...(omitted && { omittedTables: omitted }),
  };
}

function typesContext(capabilities: TableDesignerCapabilities): JsonObject {
  return {
    dialect: capabilities.dialect, defaultType: capabilities.defaultType, maxIdentifierLength: capabilities.maxIdentifierLength,
    types: capabilities.dataTypes.filter(type => !type.deprecated).slice(0, 200).map(type => ({
      id: type.id, sqlName: type.sqlName, category: type.category,
      ...(type.parameters.length && { parameters: type.parameters.map(parameter => ({ id: parameter.id, kind: parameter.kind, required: parameter.required,
        ...(parameter.min !== null && { min: parameter.min }), ...(parameter.max !== null && { max: parameter.max }),
        ...(parameter.choices.length && { choices: parameter.choices.slice(0, 20) }) })) }),
    })),
    foreignKeyActions: capabilities.foreignKeys ? { onDelete: capabilities.foreignKeys.onDelete, onUpdate: capabilities.foreignKeys.onUpdate,
      default: capabilities.foreignKeys.defaultAction } : null,
  };
}

const issueKey = (issue: ModelIssue) => `${issue.objectId}\0${issue.path}\0${issue.message}`;

/**
 * The agent target of one open model. Reads share the model's structure and active diagram; proposals are applied to a
 * copy with the modeling commands, validated offline by the target plugin (with its DDL as a preview), and committed as
 * one undoable edit only when every step succeeded and validation found no new errors. Works without any connection.
 */
export function modelTarget(actions: Pick<ModelingActions, 'assistantTarget' | 'tab' | 'assistantView' | 'edit'>, key: string): AgentTarget | null {
  const binding = actions.assistantTarget(key);
  const tab = actions.tab(key);
  if (!binding || !tab) return null;
  const engine = tab.document.model.engine;
  let capabilities: Promise<TableDesignerCapabilities> | null = null;
  const loadCapabilities = () => {
    capabilities ??= modelsApi.designerCapabilities(engine.plugin, engine.version).then(response => {
      if (response.type === 'error') throw new ReadError('types_unavailable', response.error.message);
      return response.capabilities;
    });
    capabilities.catch(() => { capabilities = null; });
    return capabilities;
  };
  const current = () => {
    const found = actions.tab(key);
    if (!found) throw new ReadError('document_closed', 'The model was closed.');
    return found;
  };

  return {
    binding,
    shares: 'The model structure (schemas, tables, columns, keys), the active diagram and your selection. No connection is used.',
    async read(tool) {
      if (tool === 'read_model') return modelContext(current().document, actions.assistantView(key));
      if (tool === 'read_model_types') return typesContext(await loadCapabilities());
      throw new ReadError('unknown_tool', 'This target offers read_model and read_model_types.');
    },
    async prepare(change, revision, signal): Promise<Prepared> {
      if (change.tool !== 'propose_model_changes') return { status: 'invalid', detail: 'This target accepts model changes only.' };
      const base = current();
      if (base.editRevision !== revision) return { status: 'stale', detail: 'The model changed after it was read.' };
      let defaults: ProposalDefaults;
      try {
        const loaded = await loadCapabilities();
        defaults = { action: loaded.foreignKeys?.defaultAction ?? 'NO ACTION', indexType: loaded.indexes?.defaultType ?? 'BTREE' };
      } catch {
        return { status: 'invalid', detail: `The ${engine.plugin} plugin could not describe its capabilities offline, so the proposal cannot be validated.` };
      }
      const applied = applyModelOperations(base.document, change.operations, defaults);
      if ('error' in applied) return { status: 'invalid', detail: applied.error };
      let before: ModelEngineeringResult, after: ModelEngineeringResult;
      try {
        [before, after] = await Promise.all([modelsApi.engineer(base.document, false, signal), modelsApi.engineer(applied.document, true, signal)]);
      } catch (error) {
        if (signal.aborted) throw error;
        return { status: 'invalid', detail: 'The target plugin could not validate the proposed model.' };
      }
      const known = new Set(before.issues.filter(issue => issue.severity === 'error').map(issueKey));
      const introduced = after.issues.filter(issue => issue.severity === 'error' && !known.has(issueKey(issue)));
      const review = { kind: 'model', items: modelChanges(base.document, applied.document), issues: after.issues.filter(issue => !known.has(issueKey(issue))),
        warnings: after.warnings, script: after.script } as const;
      if (introduced.length) {
        return { status: 'invalid', review, detail: bounded(`Validation failed:\n${introduced.map(issue => `${issue.objectName} (${issue.path}): ${issue.message}`).join('\n')}`,
          toolLimits.detailChars - 40) };
      }
      if (actions.tab(key)?.editRevision !== revision) return { status: 'stale', detail: 'The model changed while the proposal was validated.' };
      const outdated = (): Outdated | null => {
        const latest = actions.tab(key);
        if (!latest) return { decision: 'invalid', detail: 'The model was closed.' };
        return latest.editRevision === revision && latest.document === base.document ? null
          : { decision: 'stale', detail: 'The model changed after the proposal was made.' };
      };
      return { status: 'ready', review, outdated, apply: () => {
        const late = outdated();
        if (late) return { ok: false, ...late };
        actions.edit(key, applied.document);
        return { ok: true, message: 'Applied to the model as one step. Undo reverts it.' };
      } };
    },
  };
}
