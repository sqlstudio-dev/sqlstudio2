import { useId, useReducer } from 'react';
import { getEditorSettings, updateEditorSettings, type EditorSettings } from '../../editor/persistence';
import { CATEGORIES, DEFAULTS, fieldProblem, FIELDS, fieldText, type Category, type Field, type SettingKey, type Values } from '../../settings/settingsSchema';
import { Modal } from '../ui/Modal';
import { desktopInstance, notifyHost } from '../../host/bridge';

const saved = (): Values => {
  const settings = getEditorSettings();
  return Object.fromEntries(FIELDS.map(field => [field.key, settings[field.key]]));
};

interface Draft { base: Values; values: Values; category: Category; search: string; message: { text: string; problem: boolean } | null }
type DraftAction =
  | { type: 'CHANGED'; values: Values }
  | { type: 'SEARCHED'; search: string }
  | { type: 'CATEGORY_SHOWN'; category: Category }
  | { type: 'REFUSED'; field: Field; text: string }
  | { type: 'SAVED'; base: Values };

/** The dialog's draft: nothing reaches the settings before Apply or OK. */
function draftReducer(draft: Draft, action: DraftAction): Draft {
  switch (action.type) {
    case 'CHANGED': return { ...draft, values: { ...draft.values, ...action.values }, message: null };
    case 'SEARCHED': return { ...draft, search: action.search };
    case 'CATEGORY_SHOWN': return { ...draft, category: action.category, search: '' };
    case 'REFUSED': return { ...draft, category: action.field.category, search: '', message: { text: action.text, problem: true } };
    case 'SAVED': return { ...draft, base: action.base, values: action.base, message: { text: 'Settings saved.', problem: false } };
    default: return assertNever(action);
  }
}

const initialDraft = (): Draft => { const base = saved(); return { base, values: base, category: CATEGORIES[0], search: '', message: null }; };

/** All settings by category, with search. OK and Apply save valid changes; Cancel and Escape discard them. */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const [draft, dispatch] = useReducer(draftReducer, undefined, initialDraft);
  const wanted = draft.search.trim().toLowerCase();
  const shown = FIELDS.filter(field => wanted ? fieldText(field).includes(wanted) : field.category === draft.category);
  const changed = FIELDS.filter(field => draft.values[field.key] !== draft.base[field.key]);

  /** Saves the changed values; false when one of them is invalid. */
  const apply = (): boolean => {
    const invalid = changed.find(field => fieldProblem(field, draft.values[field.key]));
    if (invalid) {
      dispatch({ type: 'REFUSED', field: invalid, text: `${invalid.label}: ${fieldProblem(invalid, draft.values[invalid.key])}` });
      return false;
    }
    if (changed.length) updateEditorSettings(Object.fromEntries(changed.map(field => [field.key, draft.values[field.key]])) as Partial<EditorSettings>);
    dispatch({ type: 'SAVED', base: saved() });
    return true;
  };

  return <Modal title="Settings" onClose={onClose} panelClassName="settings-dialog" footer={<>
    <button type="button" className="secondary-button" title="Puts the settings shown here at their defaults; Apply saves them"
      onClick={() => dispatch({ type: 'CHANGED', values: Object.fromEntries((wanted ? shown : FIELDS.filter(field => field.category === draft.category))
        .map(field => [field.key, DEFAULTS[field.key]])) })}>Reset to Defaults</button>
    <span role={draft.message?.problem ? 'alert' : 'status'} className={`settings-message${draft.message?.problem ? ' problem' : ''}`}>{draft.message?.text}</span>
    <button type="button" className="run-button" onClick={() => { if (apply()) onClose(); }}>OK</button>
    <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
    <button type="button" className="secondary-button" disabled={!changed.length} onClick={() => apply()}>Apply</button>
  </>}>
    <div className="settings-layout">
      <nav aria-label="Settings categories" className="settings-categories">
        <input type="search" aria-label="Search settings" placeholder="Search settings" value={draft.search}
          onChange={event => dispatch({ type: 'SEARCHED', search: event.target.value })} />
        {CATEGORIES.map(category => <button key={category} type="button" aria-current={!wanted && category === draft.category ? 'page' : undefined}
          onClick={() => dispatch({ type: 'CATEGORY_SHOWN', category })}>{category}</button>)}
        {desktopInstance() && <button type="button" onClick={() => notifyHost('diagnostics')}>Diagnostics…</button>}
      </nav>
      <section className="settings-fields" aria-label={wanted ? 'Search results' : draft.category}>
        <h3>{wanted ? `Results for “${draft.search.trim()}”` : draft.category}</h3>
        {shown.map(field => <SettingsField key={field.key} field={field} value={draft.values[field.key]} problem={fieldProblem(field, draft.values[field.key])}
          onChange={value => dispatch({ type: 'CHANGED', values: { [field.key]: value } })} />)}
        {!shown.length && <p className="settings-empty">No setting matches.</p>}
      </section>
    </div>
  </Modal>;
}

/** One labelled control drawn from its field. */
function SettingsField({ field, value, problem, onChange }: { field: Field; value: unknown; problem: string | null; onChange: (value: unknown) => void }) {
  const id = useId();
  const note = problem ?? field.help;
  const described = { id, 'aria-invalid': problem ? true : undefined, 'aria-describedby': note ? `${id}-note` : undefined } as const;
  return <div className="settings-field" data-setting={field.key satisfies SettingKey}>
    <label htmlFor={id}>{field.label}</label>
    <div className="settings-control">
      {field.kind === 'boolean'
        ? <input {...described} type="checkbox" checked={value === true} onChange={event => onChange(event.target.checked)} />
        : field.kind === 'choice'
        ? <select {...described} value={typeof value === 'string' ? value : ''} onChange={event => onChange(event.target.value)}>
            {field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        : <><input {...described} type="number" min={field.min} max={field.max} step={field.step} value={typeof value === 'number' || typeof value === 'string' ? value : ''}
            // Text that is not yet a number stays in the draft, so it can be corrected.
            onChange={event => onChange(event.target.value.trim() === '' || Number.isNaN(Number(event.target.value)) ? event.target.value : Number(event.target.value))} />
          {field.unit && <span className="settings-unit">{field.unit}</span>}</>}
    </div>
    {note && <p id={`${id}-note`} className={problem ? 'settings-note problem' : 'settings-note'}>{note}</p>}
  </div>;
}

function assertNever(action: never): never {
  throw new Error(`Unhandled settings action: ${JSON.stringify(action)}`);
}
