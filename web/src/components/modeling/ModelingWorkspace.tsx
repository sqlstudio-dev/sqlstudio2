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


import { useEffect, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { modelsApi } from '../../api/modelsApi';
import type { ModelEngine } from '../../models/modeling';
import { useModeling } from '../../modeling/ModelingContext';
import { isModelDirty, type ModelTab } from '../../modeling/modelingReducer';
import { Modal } from '../ui/Modal';
import { ModelDocumentView } from './ModelDocumentView';
import { ModelingHome } from './ModelingHome';
import { ModelFileIcon, ModelingIcon } from './ModelingIcon';

const HOME = 'models-home';

/** The Modeling workspace: the models home and one tab per open model. Its tabs live on while other workspaces are shown. */
export function ModelingWorkspace() {
  const { state, actions, notices, dismissNotices } = useModeling();
  const [engines, setEngines] = useState<ModelEngine[]>([]);
  const [closing, setClosing] = useState<ModelTab | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  const active = state.tabs.find((tab) => tab.key === state.activeKey) ?? null;

  useEffect(() => {
    let current = true;
    modelsApi.home().then((home) => { if (current) setEngines(home.engines); }, () => undefined);
    return () => { current = false; };
  }, []);

  const requestClose = (tab: ModelTab) => {
    if (isModelDirty(tab)) { setCloseError(null); setClosing(tab); } else actions.close(tab.key, true);
  };
  const keys = [HOME, ...state.tabs.map((tab) => tab.key)];
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, key: string) => {
    const index = keys.indexOf(key);
    const next = event.key === 'ArrowRight' ? keys[(index + 1) % keys.length] : event.key === 'ArrowLeft' ? keys[(index - 1 + keys.length) % keys.length]
      : event.key === 'Home' ? keys[0] : event.key === 'End' ? keys.at(-1) : undefined;
    if (!next) return;
    event.preventDefault();
    actions.activate(next === HOME ? null : next);
    window.document.getElementById(`model-tab-${next}`)?.focus();
  };

  return <>
    <div className="editor-tabs" role="tablist" aria-label="Open models">
      <div className="editor-tab" role="presentation">
        <button type="button" role="tab" id={`model-tab-${HOME}`} className="editor-tab-open" aria-selected={!active} tabIndex={!active ? 0 : -1}
          aria-controls="model-panel" onClick={() => actions.activate(null)} onKeyDown={(event) => onKeyDown(event, HOME)}><ModelingIcon size={14} /> Models</button>
      </div>
      {state.tabs.map((tab) => <div className="editor-tab" role="presentation" key={tab.key}>
        <button type="button" role="tab" id={`model-tab-${tab.key}`} className="editor-tab-open" aria-selected={tab.key === state.activeKey}
          tabIndex={tab.key === state.activeKey ? 0 : -1} aria-controls="model-panel" title={tab.path} onClick={() => actions.activate(tab.key)}
          onKeyDown={(event) => onKeyDown(event, tab.key)}>
          <ModelFileIcon /> {tab.document.model.name}
          {isModelDirty(tab) && <span className="unsaved-marker" aria-label="unsaved changes" title="Unsaved changes">•</span>}
        </button>
        <button type="button" className="editor-tab-close" aria-label={`Close ${tab.document.model.name}`} tabIndex={-1} onClick={() => requestClose(tab)}><X size={12} /></button>
      </div>)}
    </div>
    {notices.length > 0 && <div className="home-notice error" role="alert">{notices.join(' ')}
      {' '}<button type="button" className="link-button" onClick={dismissNotices}>Dismiss</button></div>}
    <div className="workspace-panel" role="tabpanel" id="model-panel" aria-labelledby={`model-tab-${active?.key ?? HOME}`}>
      {active ? <ModelDocumentView key={active.key} tab={active} engines={engines} onCloseRequest={() => requestClose(active)} /> : <ModelingHome />}
    </div>
    {closing && <Modal title={`Save changes to ${closing.document.model.name}?`} onClose={() => setClosing(null)}
      description="The model has changes that are not saved. Closing without saving discards them.">
      {closeError && <p className="field-error" role="alert">{closeError}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setClosing(null)}>Cancel</button>
        <button type="button" className="secondary-button danger-text" onClick={() => { actions.close(closing.key, true); setClosing(null); }}>Discard</button>
        <button type="button" className="run-button" onClick={() => void actions.save(closing.key).then((failure) => {
          if (failure) setCloseError(failure); else { actions.close(closing.key, true); setClosing(null); }
        })}>Save</button>
      </div>
    </Modal>}
  </>;
}
