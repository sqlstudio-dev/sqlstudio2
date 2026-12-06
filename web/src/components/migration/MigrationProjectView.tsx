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

import { useMemo } from 'react';
import { ArrowLeft, ArrowRight, Save } from 'lucide-react';
import { useSelector } from '@xstate/react';
import type { MigrationProjectDocument, StepId } from '../../models/migration';
import { canReach, nextStep, stepGate, type MigrationActor, type MigrationSnapshot } from '../../migration/migrationMachine';
import { approvalProblems, transferProblems, conversionCurrent, endpointReady, introspectionCurrent, mappingIssues, missingRequiredChecks, schemaListCurrent } from '../../migration/project';
import { isStepAvailable, skipReason, STEP_GROUPS, stepInfo, UNAVAILABLE_REASON } from '../../migration/steps';
import { Modal } from '../ui/Modal';
import { WizardFooter, WizardLayout, WizardSidebar, WizardStep, type WizardGroup, type WizardStatus } from '../wizard/Wizard';
import { ConnectionStep } from './ConnectionStep';
import { ConversionStep, isConverting } from './ConversionStep';
import { CreateResultsStep } from './CreateResultsStep';
import { CreateSchemasStep, isExecuting } from './CreateSchemasStep';
import { TargetOptionsStep } from './TargetOptionsStep';
import { BulkTransferStep, isTransferring } from './BulkTransferStep';
import { TransferSetupStep } from './TransferSetupStep';
import { JobStepView } from './JobStepView';
import { ManualEditingStep } from './ManualEditingStep';
import { OverviewStep } from './OverviewStep';
import { SchemaSelectionStep } from './SchemaSelectionStep';
import { SourceObjectsStep } from './SourceObjectsStep';

const JOB_STEPS: StepId[] = ['fetch-schemas', 'reverse-engineer'];
/** Whether a backend job of the current step is being started or watched. */
export const isJobRunning = (snapshot: MigrationSnapshot) =>
  snapshot.matches({ wizard: { 'fetch-schemas': 'running' } }) || snapshot.matches({ wizard: { 'reverse-engineer': 'running' } });

/** Why NEXT is closed on `step`, for the footer; `null` when it is open. */
export function nextBlockedReason(step: StepId, document: MigrationProjectDocument): string | null {
  const next = nextStep(step, document.mode);
  if (!next) return null;
  if (!isStepAvailable(next)) return UNAVAILABLE_REASON;
  if (stepGate(step, document)) return null;
  switch (step) {
    case 'source': case 'target': {
      const endpoint = document[step];
      if (!endpoint?.probe) return `Choose a ${step} connection and test it.`;
      return `The ${step} login lacks: ${missingRequiredChecks(endpoint.probe).map((check) => check.label).join(', ')}.`;
    }
    case 'fetch-schemas': return 'Fetch the schema lists first.';
    case 'schema-selection': return mappingIssues(document).find((issue) => issue.severity === 'error')?.message ?? 'Select at least one schema.';
    case 'reverse-engineer': return 'Read the selected schemas first.';
    case 'source-objects': return 'Select at least one object that could be read.';
    case 'migration': return 'Convert the objects first.';
    case 'manual-editing': return conversionCurrent(document)
      ? `${document.conversion?.result.plan.blocked.length ?? 0} object(s) still block the plan; resolve or exclude them.` : 'Convert the objects first.';
    case 'target-options': return approvalProblems(document)[0] ?? 'Approve the plan for its current content and options.';
    case 'create-schemas': return 'Start the run and wait for it to finish.';
    case 'create-results': return 'Target creation has to finish first.';
    case 'transfer-setup': return transferProblems(document)[0] ?? 'Approve the copy for its current tables and options.';
    default: return null;
  }
}

function displayStatus(step: StepId, document: MigrationProjectDocument, running: boolean): WizardStatus {
  if (skipReason(document.mode, step)) return 'skipped';
  if (running && step === document.currentStep) return 'running';
  const stored = document.steps[step];
  // A result whose inputs changed is shown as needing work even if the step once completed.
  if ((step === 'fetch-schemas' && stored && stored !== 'failed' && !schemaListCurrent(document))
    || (step === 'reverse-engineer' && stored && stored !== 'failed' && !introspectionCurrent(document))
    || (step === 'migration' && stored && stored !== 'failed' && !conversionCurrent(document))) return 'invalidated';
  return stored ?? 'pending';
}

/** One open project as a wizard. `onClose` asks to close it (the owner confirms when needed). */
export function MigrationProjectView({ actor, onClose }: { actor: MigrationActor; onClose: () => void }) {
  const document = useSelector(actor, (snapshot) => snapshot.context.document);
  const running = useSelector(actor, (snapshot) => isJobRunning(snapshot) || isConverting(snapshot) || isExecuting(snapshot) || isTransferring(snapshot));
  const canBack = useSelector(actor, (snapshot) => snapshot.can({ type: 'BACK' }));
  const canNext = useSelector(actor, (snapshot) => snapshot.can({ type: 'NEXT' }));
  const dirty = useSelector(actor, (snapshot) => snapshot.context.edits !== snapshot.context.savedEdits);
  const saving = useSelector(actor, (snapshot) => snapshot.matches({ persistence: 'saving' }));
  const saveError = useSelector(actor, (snapshot) => snapshot.context.saveError);
  const sessions = useSelector(actor, (snapshot) => snapshot.context.sessions);
  const step = document.currentStep;
  const info = stepInfo(step);

  const groups = useMemo<WizardGroup[]>(() => STEP_GROUPS.map((group) => ({
    id: group.id, label: group.label,
    steps: group.steps.map((id) => {
      const skipped = skipReason(document.mode, id);
      return {
        id, label: stepInfo(id).label, number: stepInfo(id).number, status: displayStatus(id, document, running), note: skipped,
        disabledReason: !isStepAvailable(id) ? UNAVAILABLE_REASON : skipped ?? (canReach(id, document) ? null : 'Complete the earlier steps first.'),
      };
    }),
  })), [document, running]);

  const send = actor.send;
  const footer = <WizardFooter
    start={[
      { label: 'Close', onClick: onClose },
      { label: saving ? 'Saving…' : 'Save', onClick: () => send({ type: 'SAVE' }), disabled: !dirty || saving, icon: <Save size={13} /> },
    ]}
    status={saveError ? <span className="field-error">{saveError}</span> : undefined}
    end={[
      { label: 'Back', onClick: () => send({ type: 'BACK' }), disabled: !canBack, icon: <ArrowLeft size={13} /> },
      { label: 'Next', onClick: () => send({ type: 'NEXT' }), disabled: !canNext, primary: true, reason: canNext ? null : nextBlockedReason(step, document),
        icon: <ArrowRight size={13} /> },
    ]} />;

  return <>
    <WizardLayout storageKey="endless.migration.sidebarWidth" label={`Migration project ${document.project.name}`} footer={footer}
      sidebar={<WizardSidebar label="Migration task list" groups={groups} activeId={step} onSelect={(id) => send({ type: 'GOTO', step: id as StepId })} />}>
      <WizardStep number={info.number} title={info.label} description={info.description}>
        {step === 'overview' && <OverviewStep actor={actor} />}
        {(step === 'source' || step === 'target') && <ConnectionStep key={step} actor={actor} role={step} />}
        {JOB_STEPS.includes(step) && <JobStepView key={step} actor={actor} step={step as 'fetch-schemas' | 'reverse-engineer'}
          ready={endpointReady(document.source, sessions.source?.connectionId) && (step !== 'fetch-schemas' || endpointReady(document.target, sessions.target?.connectionId))} />}
        {step === 'schema-selection' && <SchemaSelectionStep actor={actor} />}
        {step === 'source-objects' && <SourceObjectsStep actor={actor} />}
        {step === 'migration' && <ConversionStep actor={actor} />}
        {step === 'manual-editing' && <ManualEditingStep actor={actor} />}
        {step === 'target-options' && <TargetOptionsStep actor={actor} />}
        {step === 'create-schemas' && <CreateSchemasStep actor={actor} />}
        {step === 'create-results' && <CreateResultsStep actor={actor} />}
        {step === 'transfer-setup' && <TransferSetupStep actor={actor} />}
        {step === 'bulk-transfer' && <BulkTransferStep actor={actor} />}
      </WizardStep>
    </WizardLayout>
  </>;
}

/** Confirms closing a project that is dirty or watching a job; closes at once otherwise. */
export function CloseProjectDialog({ actor, onCancel, onClose }: { actor: MigrationActor; onCancel: () => void; onClose: () => void }) {
  const name = useSelector(actor, (snapshot) => snapshot.context.document.project.name);
  const running = useSelector(actor, isJobRunning);
  const executing = useSelector(actor, (snapshot) => isExecuting(snapshot) || isTransferring(snapshot));
  const dirty = useSelector(actor, (snapshot) => snapshot.context.edits !== snapshot.context.savedEdits);
  const saveAndClose = () => {
    actor.send({ type: 'SAVE' });
    const subscription = actor.subscribe((snapshot) => {
      if (snapshot.matches({ persistence: 'idle' }) && snapshot.context.edits === snapshot.context.savedEdits) { subscription.unsubscribe(); onClose(); }
      else if (snapshot.matches({ persistence: 'failed' })) { subscription.unsubscribe(); onCancel(); }
    });
  };
  return <Modal title={`Close ${name}?`} onClose={onCancel}
    description={executing
      ? 'Objects or rows are being written to the target. The run continues in the backend after closing, and its sessions stay open; reopen the project to see the results.'
      : running
      ? 'A metadata job is running. Closing ends the database sessions of this project, which stops the job; its partial results are discarded.'
      : 'The project has changes that are not saved.'}>
    <div className="dialog-actions">
      <button type="button" className="secondary-button" onClick={onCancel}>Keep open</button>
      <button type="button" className="secondary-button danger-text" onClick={onClose}>{dirty ? 'Close without saving' : 'Close'}</button>
      {dirty && !running && <button type="button" className="run-button" onClick={saveAndClose}>Save and close</button>}
    </div>
  </Modal>;
}

/** Whether closing `actor`'s project needs confirmation. */
export const needsCloseConfirmation = (actor: MigrationActor) => {
  const snapshot = actor.getSnapshot();
  return isJobRunning(snapshot) || isExecuting(snapshot) || isTransferring(snapshot) || snapshot.context.edits !== snapshot.context.savedEdits;
};
