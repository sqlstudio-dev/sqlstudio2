import { useEffect, useState } from 'react';
import { modelsApi } from '../../api/modelsApi';
import { copyText } from '../../editor/clipboard';
import { useEditorSettings } from '../../editor/persistence';
import type { ModelDocument, ModelEngineeringResult } from '../../models/modeling';
import { CodeEditor } from '../sql-editor/CodeEditor';
import { Modal } from '../ui/Modal';

const ignore = () => undefined;
const noCompletion = () => null;
const previewId = 'forward-engineering';
const previewIds = [previewId];

function downloadSql(name: string, script: string) {
  const url = URL.createObjectURL(new Blob([script + '\n'], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name.replace(/[<>:"/\\|?*]/g, '_') || 'model'}.sql`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function ModelEngineeringDialog({ document, generateSql, language, onLocate, onClose }: {
  document: ModelDocument;
  generateSql: boolean;
  language: 'mysql' | 'mssql';
  onLocate: (id: string) => void;
  onClose: () => void;
}) {
  const settings = useEditorSettings();
  const [result, setResult] = useState<ModelEngineeringResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  useEffect(() => {
    const request = new AbortController();
    void modelsApi.engineer(document, generateSql, request.signal).then((value) => {
      if (!request.signal.aborted) setResult(value);
    }).catch((failure: unknown) => {
      if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'The model could not be checked.');
    });
    return () => request.abort();
  }, [document, generateSql]);

  const script = result?.script ?? '';
  return <Modal title={generateSql ? 'Forward Engineer' : 'Validate Model'} onClose={onClose} panelClassName="model-engineering-modal"
    description={generateSql ? 'Review the SQL for this model before copying or downloading it.' : 'Check the model against its target database engine and version.'}>
    {error && <p role="alert" className="home-notice error">{error}</p>}
    {!result && !error && <p role="status">Checking the model…</p>}
    {result && <>
      <p role="status">{result.issues.length ? `${result.issues.length} problems found. Fix them before generating SQL.`
        : `No errors found in ${result.tableCount} ${result.tableCount === 1 ? 'table' : 'tables'}.`}</p>
      {result.issues.length > 0 && <ul className="model-engineering-issues" aria-label="Validation issues">
        {result.issues.map((issue, index) => <li key={`${issue.objectId}:${issue.path}:${index}`}>
          <strong>{issue.objectName}</strong> <code>{issue.path}</code>
          <p>{issue.message}</p>
          <button type="button" className="secondary-button" onClick={() => onLocate(issue.objectId)}>Go to {issue.objectName}</button>
        </li>)}
      </ul>}
      {result.warnings.length > 0 && <details className="model-engineering-warnings">
        <summary>Offline validation notes ({result.warnings.length})</summary>
        <ul>{result.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
      </details>}
      {script && <div className="designer-preview-editor model-script-preview">
        <CodeEditor documentId={previewId} documentIds={previewIds} value={script} label="Generated model SQL"
          settings={settings} readOnly language={language} completion={noCompletion} onChange={ignore} onRun={ignore}
          onFormat={ignore} onCursor={ignore} />
      </div>}
    </>}
    {copyStatus && <p role="status">{copyStatus}</p>}
    <div className="dialog-actions">
      {script && <>
        <button type="button" className="secondary-button" onClick={() => void copyText(script)
          .then((ok) => setCopyStatus(ok ? 'SQL copied.' : 'Could not copy SQL. You can download it instead.'))}>Copy SQL</button>
        <button type="button" className="run-button" onClick={() => downloadSql(document.model.name, script)}>Download SQL</button>
      </>}
      <button type="button" className="secondary-button" onClick={onClose}>Close</button>
    </div>
  </Modal>;
}
