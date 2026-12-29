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

import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { MIN_QUERY_HEIGHT, setQueryHeight, useQueryHeight } from '../../editor/persistence';
import { RowSplitter, type SplitBounds } from '../ui/RowSplitter';

const MIN_RESULTS_HEIGHT = 120;

/**
 * The query above its results, with a border the user can drag. CSS shrinks the query when the window is too small for
 * the chosen height, so that height is kept for when there is room again. While dragging only this component renders:
 * `editor` and `results` keep their identity.
 */
export function EditorSplit({ editor, results, busy }: { editor: ReactNode; results: ReactNode; busy: boolean }) {
  const saved = useQueryHeight();
  const [dragged, setDragged] = useState<number | null>(null);
  const height = dragged ?? saved;
  const editorPane = useRef<HTMLDivElement>(null);
  const resultsPane = useRef<HTMLElement>(null);
  const [bounds, setBounds] = useState<SplitBounds>({ value: MIN_QUERY_HEIGHT, min: MIN_QUERY_HEIGHT, max: MIN_QUERY_HEIGHT });

  const measure = useCallback((): SplitBounds => {
    const value = editorPane.current?.offsetHeight ?? 0;
    const total = value + (resultsPane.current?.offsetHeight ?? 0);
    return { value, min: MIN_QUERY_HEIGHT, max: Math.max(MIN_QUERY_HEIGHT, total - MIN_RESULTS_HEIGHT) };
  }, []);
  const update = useCallback(() => {
    const next = measure();
    // Nothing is laid out while another tab is shown.
    if (next.value) setBounds((previous) => previous.value === next.value && previous.max === next.max ? previous : next);
  }, [measure]);
  useLayoutEffect(update, [update, height]);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(editorPane.current!);
    observer.observe(resultsPane.current!);
    return () => observer.disconnect();
  }, [update]);

  return <>
    <div ref={editorPane} className="sql-editor-pane" style={height === null ? undefined : { flexBasis: height }}>{editor}</div>
    <RowSplitter label="Query and results height" bounds={bounds} measure={measure} onDrag={setDragged}
      onCommit={setQueryHeight} onReset={() => setQueryHeight(null)} />
    <section ref={resultsPane} className="sql-editor-results console-scroll" aria-label="Results" aria-busy={busy}>{results}</section>
  </>;
}
