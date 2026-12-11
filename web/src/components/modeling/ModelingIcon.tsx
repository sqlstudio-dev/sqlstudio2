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


/** Database Modeling: two table cards joined by a relationship line. Original artwork; strokes use currentColor. */
export function ModelingIcon({ size = 19 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true">
    <rect x="2.5" y="3" width="8" height="8.5" rx="1.5" />
    <path d="M2.5 6h8M5 8.5h3" />
    <rect x="13.5" y="12.5" width="8" height="8.5" rx="1.5" />
    <path d="M13.5 15.5h8M16 18h3" />
    <path d="M10.5 7.25h2.25a1.5 1.5 0 0 1 1.5 1.5v3.75" />
    <path d="M12.6 10.6l1.65 1.9 1.65-1.9" />
  </svg>;
}

/** A model document: a sheet with a small diagram. */
export function ModelFileIcon({ size = 14 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true">
    <path d="M14 2.5H6.5A1.5 1.5 0 0 0 5 4v16a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 20V7.5z" />
    <path d="M14 2.5v5h5" />
    <rect x="8" y="11" width="3.5" height="3" rx=".5" /><rect x="12.5" y="16" width="3.5" height="3" rx=".5" />
    <path d="M11.5 12.5h1.5v3.5" />
  </svg>;
}
