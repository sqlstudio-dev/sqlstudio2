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


import type { TableDraft } from './tableDesigner';

/**
 * An offline database model as saved in a `.sqlmodel` file (version 1). Every object has a stable id that never derives
 * from its name; a file holds structure only, never connection details or credentials.
 */
export interface ModelInfo {
  id: string; name: string; description: string; author: string;
  engine: { plugin: string; version: string };
  defaultSchema: string;
  settings: Record<string, boolean | number | string>;
  createdAt: string; modifiedAt: string;
  /** Increases with every save; a save based on an older revision is refused. */
  revision: number;
}
export interface ModelTable { id: string; definition: TableDraft }
export interface ModelSchema { id: string; name: string; tables: ModelTable[] }
export interface Viewport { x: number; y: number; zoom: number }
export interface ModelDiagram { id: string; name: string; placements: Record<string, unknown>[]; viewport: Viewport }
export interface ModelDocument { format: 'endless.sqlmodel'; version: 1; model: ModelInfo; schemas: ModelSchema[]; diagrams: ModelDiagram[] }

/** What a model card shows. `error` is set when the file cannot be read (missing, damaged, newer version). */
export interface ModelSummary {
  path: string; name: string; id?: string; description?: string; engine?: string; engineVersion?: string; modifiedAt?: string; openedAt?: string;
  schemaCount?: number; tableCount?: number; diagramCount?: number;
  error?: { reason: string; message: string };
}

/** An engine a model can target: an installed plugin with a table designer and offline versions. */
export interface ModelEngine { id: string; name: string; versions: { id: string; label: string }[] }
export interface ModelIssue { severity: 'error' | 'warning'; objectId: string; objectName: string; path: string; message: string }
export interface ModelEngineeringResult { issues: ModelIssue[]; warnings: string[]; tableCount: number; script: string }
export interface ModelingHomeData { directory: string; recents: ModelSummary[]; engines: ModelEngine[] }

export interface OpenedModel {
  path: string; document: ModelDocument; summary: ModelSummary;
  /** Unsaved changes autosaved before the editor closed, newer than the file. */
  recovery: { document: ModelDocument; savedAt: string } | null;
}

export interface NewModelRequest {
  name: string; description: string; author: string; engine: string; engineVersion: string; defaultSchema: string; directory: string | null;
}
