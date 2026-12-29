import catalog from '../../../backend/assistant_tools.json';
import type { DefaultValue, ParamValue } from '../models/tableDesigner';

/** The subset of JSON Schema the editor tool catalog uses. Mirrors backend/assistant_tools.py. */
export interface JsonSchema {
  type?: string; enum?: readonly unknown[]; anyOf?: readonly JsonSchema[];
  // JSON module typing widens the catalog's per-tool property sets into one union with optional members.
  properties?: Readonly<Record<string, JsonSchema | undefined>>; required?: readonly string[];
  additionalProperties?: boolean | JsonSchema; maxProperties?: number;
  items?: JsonSchema; minItems?: number; maxItems?: number;
  minLength?: number; maxLength?: number; pattern?: string; minimum?: number; maximum?: number;
  description?: string;
}
interface ToolDefinition { name: string; targets: readonly string[]; kind: string; description: string; inputSchema: JsonSchema }

export type TargetKind = 'sql' | 'console' | 'model';
export type ReadTool = 'read_sql_context' | 'read_console_context' | 'read_model' | 'read_model_types';
export type DatabaseTool = 'inspect_schema' | 'run_query';
export const isDatabaseTool = (tool: unknown): tool is DatabaseTool => tool === 'inspect_schema' || tool === 'run_query';
export type ProposalTool = 'propose_sql_edit' | 'propose_new_query' | 'propose_console_input' | 'propose_model_changes';

export interface ColumnSpec {
  ref?: string; name: string; typeId: string; params?: Record<string, ParamValue>;
  primaryKey?: boolean; notNull?: boolean; comment?: string; defaultValue?: DefaultValue;
}
export type ColumnPatch = Partial<Omit<ColumnSpec, 'ref'>>;
/** One step of a model proposal. `table`, `child`, `parent` and `column` name an existing id or a ref from an earlier step. */
export type ModelOperation =
  | { op: 'add_table'; ref: string; schemaId: string; name: string; comment?: string; columns: ColumnSpec[]; placement?: { diagramId: string; x: number; y: number } }
  | { op: 'add_column'; table: string; column: ColumnSpec }
  | ({ op: 'update_column'; table: string; column: string } & ColumnPatch)
  | { op: 'remove_column'; table: string; column: string }
  | { op: 'rename_table'; table: string; name: string }
  | { op: 'add_foreign_key'; child: string; parent: string; name: string; columns: { child: string; parent: string }[]; onDelete?: string; onUpdate?: string }
  | { op: 'place_table'; diagramId: string; table: string; x: number; y: number };

export type ProposalChange =
  | { tool: 'propose_sql_edit'; summary: string; replacement: string }
  | { tool: 'propose_new_query'; summary: string; title: string; sql: string }
  | { tool: 'propose_console_input'; summary: string; sql: string }
  | { tool: 'propose_model_changes'; summary: string; operations: ModelOperation[] };

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

const definitions: readonly ToolDefinition[] = catalog.tools;
export const toolLimits = catalog.limits;
const byName = new Map(definitions.map(tool => [tool.name, tool]));
const MAX_DEPTH = 12;

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first violation of `schema`, worded exactly as the Python validator words it, or null. */
export function problem(schema: JsonSchema, value: unknown, path = 'input', depth = 0): string | null {
  if (depth > MAX_DEPTH) return `${path}: nested too deeply`;
  if (schema.anyOf) {
    const op = record(value) ? value.op : undefined;
    const tagged = schema.anyOf.filter(option => option.properties?.op?.enum?.includes(op));
    const found = (tagged.length ? tagged : schema.anyOf).map(option => problem(option, value, path, depth + 1));
    return found.includes(null) ? null : tagged.length ? found[0] : `${path}: matches no allowed form`;
  }
  if (schema.enum && !schema.enum.includes(value)) return `${path}: expected one of ${schema.enum.join(', ')}`;
  switch (schema.type) {
    case 'object': {
      if (!record(value)) return `${path}: expected object`;
      const entries = Object.entries(value);
      if (schema.maxProperties !== undefined && entries.length > schema.maxProperties) return `${path}: at most ${schema.maxProperties} entries`;
      const missing = schema.required?.find(name => !(name in value));
      if (missing) return `${path}.${missing}: required`;
      const extra = schema.additionalProperties ?? true;
      for (const [name, item] of entries) {
        if ([...name].length > 128) return `${path}: invalid property name`;
        // Own properties only: inherited names such as constructor must not count as declared.
        const own = schema.properties && Object.hasOwn(schema.properties, name) ? schema.properties[name] : undefined;
        const sub = own ?? extra;
        if (sub === false) return `${path}.${name}: not allowed`;
        if (sub === true) continue;
        const found = problem(sub, item, `${path}.${name}`, depth + 1);
        if (found) return found;
      }
      return null;
    }
    case 'array': {
      if (!Array.isArray(value)) return `${path}: expected array`;
      if (value.length < (schema.minItems ?? 0)) return `${path}: at least ${schema.minItems} items`;
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path}: at most ${schema.maxItems} items`;
      for (const [index, item] of value.entries()) {
        const found = problem(schema.items ?? {}, item, `${path}[${index}]`, depth + 1);
        if (found) return found;
      }
      return null;
    }
    case 'string': {
      if (typeof value !== 'string') return `${path}: expected string`;
      const length = [...value].length;
      if (length < (schema.minLength ?? 0)) return schema.minLength === 1 ? `${path}: must not be empty` : `${path}: too short`;
      if (schema.maxLength !== undefined && length > schema.maxLength) return `${path}: at most ${schema.maxLength} characters`;
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${path}: invalid format`;
      return null;
    }
    case 'integer': case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isSafeInteger(value))) return `${path}: expected ${schema.type}`;
      if (schema.minimum !== undefined && value < schema.minimum) return `${path}: at least ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${path}: at most ${schema.maximum}`;
      return null;
    case 'boolean': return typeof value === 'boolean' ? null : `${path}: expected boolean`;
    default: return null;
  }
}

/** Why `tool` with `input` is not an acceptable call for a target, in the Python helper's wording; null when it is. */
export function callProblem(kind: TargetKind, tool: unknown, input: unknown): string | null {
  const definition = typeof tool === 'string' ? byName.get(tool) : undefined;
  if (!definition || !definition.targets.includes(kind)) return 'unknown_tool: this editor target does not offer that tool';
  const found = problem(definition.inputSchema, input);
  if (found) return `invalid_input: ${found}`;
  if (definition.kind === 'proposal' && encodedSize(input) > toolLimits.changeBytes)
    return 'invalid_input: the proposal is too large; propose fewer or smaller changes';
  if (isDatabaseTool(tool) && encodedSize(input) > toolLimits.resultBytes)
    return 'invalid_input: the database request is too large';
  return null;
}

export const isReadTool = (tool: unknown): tool is ReadTool | DatabaseTool => typeof tool === 'string' && byName.get(tool)?.kind === 'read';
export const isProposalTool = (tool: unknown): tool is ProposalTool => typeof tool === 'string' && byName.get(tool)?.kind === 'proposal';
export const toolTargets = (tool: string): readonly string[] => byName.get(tool)?.targets ?? [];

/** The SQL a proposal would insert; null for a model proposal. */
export const proposalSql = (change: ProposalChange): string | null =>
  change.tool === 'propose_model_changes' ? null : change.tool === 'propose_sql_edit' ? change.replacement : change.sql;

/** A proposal from the helper as a typed change, or null when it does not match its tool's schema. */
export function parseChange(tool: unknown, change: unknown): ProposalChange | null {
  if (!isProposalTool(tool) || problem(byName.get(tool)!.inputSchema, change) || !record(change)) return null;
  // The catalog schema just validated every field of this tool's input, so the shape below is guaranteed.
  return { ...change, tool } as ProposalChange;
}

/**
 * Serialized size as the helper measures it (JSON with non-ASCII escaped), never smaller than its measure. Python pads a
 * one-digit negative exponent (1e-07 where JavaScript writes 1e-7); counting those inside strings too only over-counts.
 */
export const encodedSize = (value: unknown) => {
  const json = JSON.stringify(value);
  return json.replace(/[\u007f-￿]/g, '\\uXXXX').length + (json.match(/e-\d(?!\d)/g)?.length ?? 0);
};
