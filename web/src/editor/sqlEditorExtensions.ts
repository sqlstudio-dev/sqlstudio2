/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { MSSQL, MySQL, sql } from '@codemirror/lang-sql';
import { linter, lintGutter, lintKeymap, type Diagnostic } from '@codemirror/lint';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  crosshairCursor, drawSelection, dropCursor, EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars,
  highlightWhitespace, keymap, lineNumbers, rectangularSelection, type KeyBinding,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import type { EditorSettings } from './persistence';
import type { SchemaMetadataStore } from '../schema/SchemaMetadataStore';
import { identifierForEditor } from '../sql/identifiers';
import { splitBatches } from '../sql/batches';
import { parseScript } from '../sql/statements';

// --- look -------------------------------------------------------------------------------------------------------

/** Dark theme matching web/src/console.css (VS Code dark palette). */
const theme = EditorView.theme({
  '&': { height: '100%', color: '#d4d4d4', backgroundColor: '#1e1e1e' },
  '.cm-content': { fontFamily: "'IBM Plex Mono', Consolas, monospace", caretColor: '#aeafad' },
  '.cm-scroller': { fontFamily: "'IBM Plex Mono', Consolas, monospace", lineHeight: '1.6' },
  '&.cm-focused': { outline: 'none' },
  '&.cm-focused .cm-cursor': { borderLeftColor: '#aeafad' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: '#264f78' },
  '.cm-activeLine': { backgroundColor: '#ffffff0a' },
  '.cm-gutters': { backgroundColor: '#1e1e1e', color: '#858585', border: 'none' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#c6c6c6' },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: '#0064001a', outline: '1px solid #888' },
  '.cm-nonmatchingBracket': { color: '#f48771' },
  '.cm-searchMatch': { backgroundColor: '#623315', outline: '1px solid #9e6a03' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: '#515c6a' },
  '.cm-selectionMatch': { backgroundColor: '#add6ff26' },
  '.cm-panels': { backgroundColor: '#252526', color: '#cccccc' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid #3f3f46' },
  '.cm-panel input, .cm-panel button': { color: '#cccccc', backgroundColor: '#3c3c3c', border: '1px solid #3f3f46' },
  '.cm-tooltip': { backgroundColor: '#252526', border: '1px solid #454545', color: '#cccccc' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: '#04395e', color: '#ffffff' },
  '.cm-completionDetail': { color: '#9d9d9d', fontStyle: 'normal', marginLeft: '1em' },
  '.cm-highlightSpace': { backgroundImage: 'radial-gradient(circle at 50% 55%, #6a6a6a 11%, transparent 5%)' },
  '.cm-highlightTab': { backgroundImage: 'none', borderBottom: '1px dotted #6a6a6a' },
}, { dark: true });

const highlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: '#569cd6' },
  { tag: [tags.bool, tags.null, tags.atom], color: '#569cd6' },
  { tag: [tags.string, tags.special(tags.string)], color: '#ce9178' },
  { tag: [tags.number], color: '#b5cea8' },
  { tag: [tags.lineComment, tags.blockComment, tags.comment], color: '#6a9955', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.standard(tags.name)], color: '#4ec9b0' },
  { tag: [tags.function(tags.variableName), tags.standard(tags.variableName)], color: '#dcdcaa' },
  { tag: [tags.special(tags.name), tags.quote], color: '#9cdcfe' },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: '#d4d4d4' },
  { tag: tags.invalid, color: '#f48771' },
]);

// --- diagnostics ------------------------------------------------------------------------------------------------

/** Problems detectable without a server: unterminated literals and comments, parentheses, split routines. */
/** Problems found without a server: MySQL statement boundaries, or SQL Server batches (GO) for T-SQL. */
export const sqlDiagnostics = (text: string, language: 'mysql' | 'mssql' = 'mysql'): Diagnostic[] =>
  (language === 'mssql' ? splitBatches(text).problems : parseScript(text).problems).map((problem) => ({ from: problem.from, to: Math.max(problem.to, problem.from + 1), severity: problem.severity, message: problem.message, source: 'SQL' }))
    .map((diagnostic) => ({ ...diagnostic, to: Math.min(diagnostic.to, text.length) }));

// --- completion -------------------------------------------------------------------------------------------------

const IDENTIFIER = String.raw`(?:\x60(?:[^\x60]|\x60\x60)*\x60|[A-Za-z0-9_$]+)`;
const unquote = (name: string) => name.startsWith('`') ? name.slice(1, -1).replaceAll('``', '`') : name;
const TABLE_REFERENCE = new RegExp(String.raw`\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+(${IDENTIFIER})(?:\s*\.\s*(${IDENTIFIER}))?`, 'gi');

/** Tables named after FROM/JOIN/UPDATE/INTO in the text, resolved against the default schema. */
export function referencedTables(text: string, defaultSchema: string | null): { schema: string; table: string }[] {
  const tables = new Map<string, { schema: string; table: string }>();
  for (const match of text.matchAll(TABLE_REFERENCE)) {
    const [first, second] = [match[1], match[2]].map((part) => part && unquote(part));
    const reference = second ? { schema: first, table: second } : defaultSchema ? { schema: defaultSchema, table: first } : null;
    if (reference) tables.set(`${reference.schema}\0${reference.table}`, reference);
  }
  return [...tables.values()];
}


/**
 * Schema-aware completion from this session's metadata cache: schemas, the default schema's tables and views,
 * `schema.` objects, `table.` columns, and columns of tables the statement mentions. Each level is fetched at most
 * once (then cached), never per keystroke.
 */
export function schemaCompletionSource(metadata: () => SchemaMetadataStore | null, defaultSchema: () => string | null,
  forEditor: (name: string) => string = identifierForEditor): CompletionSource {
  // Names are inserted the way the session's dialect writes them.
  const option = (name: string, type: string, detail: string, boost = 0): Completion => ({ label: name, apply: forEditor(name), type, detail, boost });
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const store = metadata();
    if (!store?.sessionId) return null;
    const qualified = context.matchBefore(new RegExp(String.raw`(${IDENTIFIER})\.([A-Za-z0-9_$]*)$`));
    const schema = defaultSchema();
    if (qualified) {
      const qualifier = unquote(/^(.*)\.[^.]*$/s.exec(qualified.text)![1]);
      const from = qualified.to - (/[A-Za-z0-9_$]*$/.exec(qualified.text)?.[0].length ?? 0);
      const schemas = await store.ensure('schemas');
      if (schemas.some((item) => item.name === qualifier)) {
        const [tables, views, functions] = await Promise.all([store.ensure('tables', { schema: qualifier }), store.ensure('views', { schema: qualifier }),
          store.ensure('functions', { schema: qualifier })]);
        return { from, validFor: /^[A-Za-z0-9_$]*$/, options: [
          ...tables.map((item) => option(item.name, 'class', 'table')), ...views.map((item) => option(item.name, 'class', 'view')),
          ...functions.map((item) => option(item.name, 'function', 'function'))] };
      }
      if (!schema) return null;
      const columns = await store.ensure('columns', { schema, table: qualifier });
      return { from, validFor: /^[A-Za-z0-9_$]*$/, options: columns.map((item) => option(item.name, 'property', item.type)) };
    }
    const word = context.matchBefore(/[A-Za-z0-9_$]+$/);
    if (!word && !context.explicit) return null;
    const statementText = context.state.doc.toString();
    const [schemas, tables, views, columnLists] = await Promise.all([
      store.ensure('schemas'),
      schema ? store.ensure('tables', { schema }) : Promise.resolve([]),
      schema ? store.ensure('views', { schema }) : Promise.resolve([]),
      Promise.all(referencedTables(statementText, schema).slice(0, 8).map(async (reference) =>
        (await store.ensure('columns', reference)).map((column) => option(column.name, 'property', `${reference.table} · ${column.type}`, 2)))),
    ]);
    return { from: word?.from ?? context.pos, validFor: /^[A-Za-z0-9_$]*$/, options: [
      ...columnLists.flat(), ...tables.map((item) => option(item.name, 'class', 'table', 1)), ...views.map((item) => option(item.name, 'class', 'view', 1)),
      ...schemas.map((item) => option(item.name, 'namespace', 'schema')),
    ] };
  };
}

// --- setup ------------------------------------------------------------------------------------------------------

export interface EditorCompartments { wrap: Compartment; minimap: Compartment; whitespace: Compartment; fontSize: Compartment; readOnly: Compartment }
export const createCompartments = (): EditorCompartments => ({
  wrap: new Compartment(), minimap: new Compartment(), whitespace: new Compartment(), fontSize: new Compartment(), readOnly: new Compartment(),
});

/** The minimap is off by default, so its package loads the first time it is turned on. */
let minimap: Extension | null = null;
let minimapLoading: Promise<void> | null = null;
export const minimapReady = () => minimap !== null;
export function loadMinimap(): Promise<void> {
  minimapLoading ??= import('@replit/codemirror-minimap').then(({ showMinimap }) => {
    minimap = showMinimap.compute(['doc'], () => ({
      create: () => ({ dom: document.createElement('div') }), displayText: 'blocks', showOverlay: 'always',
    }));
  }).catch((error: unknown) => { minimapLoading = null; throw error; });
  return minimapLoading;
}
const minimapFor = (settings: EditorSettings): Extension => (settings.minimap && minimap) || [];

/** Effects that apply preferences to an editor's compartments. */
export function settingsEffects(compartments: EditorCompartments, settings: EditorSettings, readOnly: boolean) {
  return [
    compartments.wrap.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
    compartments.minimap.reconfigure(minimapFor(settings)),
    compartments.whitespace.reconfigure(settings.showWhitespace ? highlightWhitespace() : []),
    compartments.fontSize.reconfigure(EditorView.theme({ '&': { fontSize: `${settings.fontSize}px` } })),
    compartments.readOnly.reconfigure(EditorState.readOnly.of(readOnly)),
  ];
}

export interface EditorSetup {
  label: string;
  /** Highlighting and keyword completion; MySQL unless the connection's dialect is T-SQL. */
  language?: 'mysql' | 'mssql';
  compartments: EditorCompartments;
  settings: EditorSettings;
  readOnly: boolean;
  keys: KeyBinding[];
  completion: CompletionSource;
  onUpdate: Extension;
}

/** Everything one SQL editor state needs. Keys of the tool come first so they win over CodeMirror's defaults. */
export function editorExtensions(setup: EditorSetup): Extension[] {
  const { compartments, settings } = setup;
  return [
    lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), drawSelection(), dropCursor(),
    EditorState.allowMultipleSelections.of(true), indentOnInput(), bracketMatching(), closeBrackets(),
    rectangularSelection(), crosshairCursor(), highlightActiveLine(), highlightSelectionMatches(),
    sql({ dialect: setup.language === 'mssql' ? MSSQL : MySQL, upperCaseKeywords: true }),
    (setup.language === 'mssql' ? MSSQL : MySQL).language.data.of({ autocomplete: setup.completion }),
    autocompletion({ activateOnTypingDelay: 150 }),
    linter((view) => sqlDiagnostics(view.state.doc.toString(), setup.language), { delay: 400 }), lintGutter(),
    syntaxHighlighting(highlightStyle), theme,
    keymap.of([...setup.keys, ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...completionKeymap, ...lintKeymap, indentWithTab]),
    EditorView.contentAttributes.of({
      'aria-label': setup.label, 'aria-multiline': 'true',
      'aria-description': 'Ctrl or Command plus Enter runs the selection or the statement at the cursor; with Shift it runs everything. Tab indents: press Escape, then Tab, to leave the editor.',
    }),
    compartments.wrap.of(settings.wordWrap ? EditorView.lineWrapping : []),
    compartments.minimap.of(minimapFor(settings)),
    compartments.whitespace.of(settings.showWhitespace ? highlightWhitespace() : []),
    compartments.fontSize.of(EditorView.theme({ '&': { fontSize: `${settings.fontSize}px` } })),
    compartments.readOnly.of(EditorState.readOnly.of(setup.readOnly)),
    setup.onUpdate,
  ];
}

// --- formatting -------------------------------------------------------------------------------------------------

/**
 * MySQL formatting with sql-formatter, loaded on first use. Scripts with DELIMITER commands are refused: the formatter
 * does not understand them and would rewrite routine bodies incorrectly.
 */
export async function formatSql(text: string): Promise<{ text: string } | { error: string }> {
  const script = parseScript(text);
  if (script.delimiters.length) return { error: 'Scripts with DELIMITER commands cannot be formatted. Select a single statement to format it.' };
  if (script.problems.some((problem) => problem.severity === 'error')) return { error: 'Fix the marked problems before formatting.' };
  try {
    const { format } = await import('sql-formatter');
    return { text: format(text, { language: 'mysql', keywordCase: 'upper', tabWidth: 2 }) };
  } catch (error) {
    return { error: error instanceof Error ? `Could not format: ${error.message}` : 'Could not format this SQL.' };
  }
}
