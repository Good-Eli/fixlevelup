/**
 * P07-01a · workflow compatibility guard (D5).
 *
 * Versioning of workflow rows is deliberately NOT introduced (D5). The safety of
 * the new customer-channel row rests on one property: it can never be selected for
 * an `F` or `S` actor, whatever the status or branch. This test states that
 * property directly, so a later edit that widens `actors` of an existing row — or
 * that replaces the `C` row with a shared one — fails here instead of in
 * production.
 */
import { describe, expect, it } from 'vitest';
import {
  ALL_STATUSES, decide, REGISTRY, SUPPORTED_WORKFLOW_VERSIONS, WORKFLOW_VERSION,
} from '../src/requests/workflow/registry.js';
import type { ActorClass, DispatchBranch, RegistryCommand, RequestStatus } from '../src/requests/workflow/registry.js';

const BRANCHES: readonly (DispatchBranch | undefined)[] = [undefined, 'PHONE', 'MESSENGER'];
const CREATE_COMMANDS: readonly RegistryCommand[] = ['CreateCallback', 'CreateRepair'];

/** Every (command, status, type, branch) cell the F and S actors can ever face. */
function cells(): { command: RegistryCommand; status: RequestStatus | null; type: 'REPAIR' | 'CALLBACK' | null;
  branch: DispatchBranch | undefined }[] {
  const result = [];
  for (const command of CREATE_COMMANDS) {
    for (const branch of BRANCHES) {
      for (const type of [null, 'REPAIR', 'CALLBACK'] as const) {
        result.push({ command, status: null, type, branch });
      }
    }
  }
  for (const status of ALL_STATUSES) {
    for (const command of CREATE_COMMANDS) {
      for (const branch of BRANCHES) {
        result.push({ command, status, type: null, branch });
      }
    }
  }
  return result;
}

describe('P07 workflow compatibility', () => {
  it('never classifies a CreateRepair cell for F/S as the customer channel row', () => {
    for (const cell of cells()) {
      for (const actor of ['F', 'S'] as const) {
        const result = decide({ workflowVersion: WORKFLOW_VERSION, command: cell.command, actor,
          status: cell.status, type: cell.type, ...(cell.branch === undefined ? {} : { branch: cell.branch }) });
        // The only executable repair-creation target for F is a channel WAIT, and
        // for S it is NEW or a channel WAIT. `NEW` for F would mean the C row leaked.
        if (result.decision === 'EXECUTABLE' && cell.command === 'CreateRepair' && actor === 'F') {
          expect(result.target, `F ${String(cell.branch)} ${String(cell.status)}`).not.toBe('NEW');
        }
        if (result.decision === 'EXECUTABLE' && cell.command === 'CreateRepair' && actor === 'S') {
          // `null` is the caller-resolved channel target (REPAIR_MESSENGER); the
          // channel WAIT states are resolved from the chosen messenger.
          expect([null, 'NEW', 'WAITING_TELEGRAM_LINK', 'WAITING_CHANNEL_LINK']).toContain(result.target);
        }
      }
    }
  });

  it('executes the customer channel row exactly once and only for C', () => {
    const result = decide({ workflowVersion: WORKFLOW_VERSION, command: 'CreateRepair', actor: 'C',
      status: null, type: 'REPAIR', branch: 'MESSENGER' });
    expect(result).toMatchObject({ decision: 'EXECUTABLE', target: 'NEW', resultingType: 'REPAIR' });
    for (const actor of ['F', 'S', 'T', 'System', 'F+CLAIMANT'] as const) {
      const other = decide({ workflowVersion: WORKFLOW_VERSION, command: 'CreateRepair', actor,
        status: null, type: 'REPAIR', branch: 'MESSENGER' });
      expect(other.target, actor).not.toBe('NEW');
    }
  });

  it('keeps every existing row actor set narrow (a widened row fails here)', () => {
    // The exact actor sets of the §6.1/§6.2 rows that existed before P07. A new row
    // is allowed; changing one of these is a contract change that needs its own
    // decision, so it must be a deliberate edit of this expectation too.
    const expected: readonly (readonly [RegistryCommand, readonly ActorClass[]])[] = [
      ['CreateCallback', ['F', 'S']],
      ['CreateRepair', ['F']],
      ['CreateRepair', ['S']],
      ['CreateRepair', ['S']],
      ['CreateRepair', ['C']],
      ['StartReview', ['S']],
      ['ConvertCallback', ['S']],
      ['ChangeDetails', ['S']],
      ['RecordCoverageAssessment', ['S']],
      ['ChangeContact', ['S']],
      ['ChooseCallback', ['F']],
      ['WithdrawPhonePermission', ['F', 'S']],
      ['ReadyForDispatch', ['S']],
      ['ReadyForDispatch', ['S']],
      ['CancelRequest', ['F']],
      ['CancelRequest', ['S']],
    ];
    const createRows = REGISTRY.slice(0, 16).map((row) => [row.command, row.actors] as const);
    expect(createRows).toEqual(expected);
  });

  it('does not add a workflow version for the new row', () => {
    expect(SUPPORTED_WORKFLOW_VERSIONS).toEqual(['wf-r2-p05-v1']);
  });

  it('gives StartReview the C request without a new row', () => {
    // `StartReview` already accepts NEW for a staff actor with no branch, which is
    // exactly the state a channel request is created in.
    const result = decide({ workflowVersion: WORKFLOW_VERSION, command: 'StartReview', actor: 'S',
      status: 'NEW', type: 'REPAIR', branch: 'MESSENGER' });
    expect(result).toMatchObject({ decision: 'EXECUTABLE', target: 'MANAGER_REVIEW' });
  });
});
