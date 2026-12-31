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

import { useLayoutEffect, useRef, type ReactNode } from 'react';

/**
 * Declares the horizontal scrollbar (`wide`) if the columns do not fit. A table that fits next to the present bars, or
 * is wider than the whole box, is clear at once. In between the answer depends on the bars, and those on the previous
 * size of the box, so they are hidden while measuring: only a vertical bar that the rows need by themselves takes
 * width. It all happens before the next paint.
 */
function declareScrollbar(grid: HTMLElement) {
  let wide = grid.scrollWidth > grid.offsetWidth;
  if (wide || grid.scrollWidth <= grid.clientWidth) { grid.classList.toggle('wide', wide); return; }
  const { scrollLeft, scrollTop } = grid;
  grid.style.overflow = 'hidden';
  if (grid.scrollHeight > grid.clientHeight) grid.style.overflowY = 'scroll';
  wide = grid.scrollWidth > grid.clientWidth;
  grid.style.overflow = '';
  grid.classList.toggle('wide', wide);
  // Without the horizontal bar the box is taller, which moves a grid that is scrolled to its end.
  if (grid.scrollTop !== scrollTop) grid.scrollTop = scrollTop;
  if (grid.scrollLeft !== scrollLeft) grid.scrollLeft = scrollLeft;
}

/**
 * The scrolling box around a result table. WebKit fixes the height of a box in a flex layout before `overflow:auto`
 * adds the horizontal scrollbar, so the bar covered the last row. CSS alone cannot tell whether the columns fit, so
 * this measures it and declares the bar up front; a table that fits gets no bar and no empty strip.
 * `data` is what the table shows: a new value measures before paint, any other render leaves it to the ResizeObserver.
 */
export function ResultGrid({ data, children }: { data: unknown; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (box.current) declareScrollbar(box.current); }, [data]);
  useLayoutEffect(() => {
    const grid = box.current;
    if (!grid || typeof ResizeObserver === 'undefined') return;
    // The class changes the observed height, so it waits for the next frame to avoid an observer loop.
    let frame = 0;
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => declareScrollbar(grid)); });
    observer.observe(grid);
    if (grid.firstElementChild) observer.observe(grid.firstElementChild);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, []);
  return <div ref={box} className="result-grid-wrap">{children}</div>;
}
