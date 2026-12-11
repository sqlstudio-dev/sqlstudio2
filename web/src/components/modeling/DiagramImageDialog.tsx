import { useState } from 'react';
import { useReactFlow } from '@xyflow/react';
import { diagramImage, diagramPng, type ImageOptions } from '../../modeling/diagramImage';
import { Modal } from '../ui/Modal';

export function DiagramImageDialog({ canvas, name, selection, onClose }: {
  canvas: HTMLElement; name: string; selection: readonly string[]; onClose: () => void;
}) {
  const flow = useReactFlow();
  const [scope, setScope] = useState<ImageOptions['scope']>('diagram');
  const [format, setFormat] = useState('svg');
  const [scale, setScale] = useState(1);
  const [grid, setGrid] = useState(false);
  const [transparent, setTransparent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const download = async () => {
    setBusy(true);
    setError('');
    try {
      const image = diagramImage(canvas, flow.getViewport(), flow.getEdges(), selection, { scope, scale, grid, transparent });
      const blob = format === 'png' ? await diagramPng(image) : image.blob;
      const link = document.createElement('a');
      const url = URL.createObjectURL(blob);
      link.href = url;
      link.download = name.replace(/[<>:"/\\|?*]/g, '_') + '.' + format;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Image export failed.'); }
    finally { setBusy(false); }
  };
  return <Modal title="Export diagram image" onClose={onClose} footer={
    <button className="run-button" disabled={busy} onClick={() => void download()}>Download image</button>}>
    <div className="model-properties">
      <label>Area<select value={scope} onChange={event => setScope(event.target.value as ImageOptions['scope'])}>
        <option value="diagram">Entire diagram</option><option value="selection" disabled={!selection.length}>Selected objects</option>
        <option value="viewport">Current viewport</option></select></label>
      <label>Format<select value={format} onChange={event => setFormat(event.target.value)}>
        <option value="svg">SVG</option><option value="png">PNG</option></select></label>
      <label>Scale<select value={scale} onChange={event => setScale(Number(event.target.value))}>
        {[0.5, 1, 2, 4].map(value => <option key={value} value={value}>{value}×</option>)}</select></label>
    </div>
    <label className="designer-flag"><input type="checkbox" checked={transparent} onChange={event => setTransparent(event.target.checked)} /> Transparent background</label>
    <label className="designer-flag"><input type="checkbox" checked={grid} onChange={event => setGrid(event.target.checked)} /> Include grid</label>
    {error && <p className="field-error" role="alert">{error}</p>}
  </Modal>;
}
