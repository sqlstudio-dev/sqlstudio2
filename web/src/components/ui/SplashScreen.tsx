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

import { useEffect, useState } from 'react';
import { notifyHost } from '../../host/bridge';

/** How long the splash takes to fade out once everything is loaded. */
const FADE_MS = 280;
/** The shortest time the splash stays up, counted from the start of the page load, so a fast start-up still shows it. */
export const SPLASH_MINIMUM_MS = 3000;

/**
 * Whether the app is still starting: while `loading`, and until at least `minimumMs` have passed since the page began
 * loading (`performance.now()` counts from navigation start, so the native host's splash time is included).
 */
export function useStarting(loading: boolean, minimumMs = SPLASH_MINIMUM_MS): boolean {
  const [held, setHeld] = useState(() => performance.now() < minimumMs);
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => setHeld(false), Math.max(0, minimumMs - performance.now()));
    return () => clearTimeout(timer);
  }, [held, minimumMs]);
  return loading || held;
}

/**
 * The start-up splash: the product image centered over the blurred, inert application until everything it needs is
 * loaded. It matches the static copy in index.html and the native hosts' own splash, so start-up shows one image throughout.
 */
export function SplashScreen({ loading, status }: { loading: boolean; status: string }) {
  const [shown, setShown] = useState(loading);
  useEffect(() => {
    // Two frames: the splash is painted before the native host removes its own copy, so nothing flashes in between.
    let second = 0;
    const first = requestAnimationFrame(() => { second = requestAnimationFrame(() => notifyHost('splash-shown')); });
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, []);
  useEffect(() => {
    if (loading) { setShown(true); return; }
    const timer = setTimeout(() => setShown(false), FADE_MS);
    return () => clearTimeout(timer);
  }, [loading]);
  if (!shown) return null;
  return <div className={`splash${loading ? '' : ' leaving'}`} role="status" aria-live="polite" aria-label={loading ? status : 'Loaded'}>
    <img className="splash-image" src="./splash.png" srcSet="./splash.png 1x, ./splash@2x.png 2x" width={574} height={339} alt="MySQL Studio" />
    <p className="splash-status">{loading ? status : ''}</p>
  </div>;
}
