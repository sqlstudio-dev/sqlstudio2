import { defaultEditorSettings, FONT_SIZES, type EditorSettings } from '../editor/persistence';

/**
 * The settings the Settings dialog edits. One list of fields drives its categories, controls, validation and defaults,
 * so a setting exists in all of them or in none. Values are stored by editor/persistence.ts.
 */
export const CATEGORIES = ['SQL Editor', 'Database Modeling', 'Appearance'] as const;
export type Category = typeof CATEGORIES[number];
export type SettingKey = keyof EditorSettings;

type Kind =
  | { kind: 'boolean' }
  | { kind: 'choice'; options: readonly { value: string; label: string }[] }
  | { kind: 'number'; min: number; max: number; step: number; unit?: string };
export type Field = Kind & { key: SettingKey; category: Category; label: string; help?: string };

export const FIELDS: readonly Field[] = [
  { key: 'theme', category: 'Appearance', label: 'Color theme', kind: 'choice',
    options: [{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }, { value: 'system', label: 'Same as the system' }],
    help: 'Also in the View menu.' },
  { key: 'fontSize', category: 'SQL Editor', label: 'Font size', kind: 'number', min: FONT_SIZES.min, max: FONT_SIZES.max, step: 1, unit: 'px' },
  { key: 'wordWrap', category: 'SQL Editor', label: 'Word wrap', kind: 'boolean' },
  { key: 'minimap', category: 'SQL Editor', label: 'Minimap', kind: 'boolean' },
  { key: 'showWhitespace', category: 'SQL Editor', label: 'Show whitespace', kind: 'boolean' },
  { key: 'previewLimit', category: 'SQL Editor', label: 'Select Rows limit', kind: 'number', min: 1, max: 1_000_000, step: 100, unit: 'rows',
    help: 'Rows that Select Rows and a double click on a table fetch.' },
  { key: 'snapToGrid', category: 'Database Modeling', label: 'Snap to grid', kind: 'boolean',
    help: 'Whether a model view opens with snap to grid on. Its toolbar button still changes it for that view.' },
  { key: 'relationshipNames', category: 'Database Modeling', label: 'Show relationship names', kind: 'boolean',
    help: 'Whether a model view opens showing relationship names.' },
];

export type Values = Partial<Record<SettingKey, unknown>>;
export const DEFAULTS: Values = Object.fromEntries(FIELDS.map(field => [field.key, defaultEditorSettings[field.key]]));

/** Why a draft value cannot be saved, or null. A number field may hold typed text until it is corrected. */
export function fieldProblem(field: Field, value: unknown): string | null {
  if (field.kind === 'boolean') return typeof value === 'boolean' ? null : 'Choose on or off.';
  if (field.kind === 'choice') return field.options.some(option => option.value === value) ? null : 'Choose one of the options.';
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Enter a number.';
  if (!Number.isInteger(value)) return 'Enter a whole number.';
  if (value < field.min || value > field.max) return `Enter a number from ${field.min.toLocaleString()} to ${field.max.toLocaleString()}.`;
  return null;
}

/** The searchable text of a field. */
export const fieldText = (field: Field) => `${field.label} ${field.category} ${field.help ?? ''}`.toLowerCase();
