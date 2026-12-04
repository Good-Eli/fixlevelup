/**
 * P07-05b · Idempotent replay and Round 7 replay-before-version-check for
 * `SendClientMessage` and `SendStaffMessage` (docs/P07-05-CONTRACT.md §5.1, §10).
 */
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { sendClientMessage, sendStaffMessage } from '../src/contact-tasks/messages.js';
import { readGroupHistory } from '../src/history/projection/history.js';
import type { RevocationRuntimeGate } from '../src/history/revocation/reconciler.js';
import { readClientCard } from '../src/history/projection/card.js';
import type { KeyringConfig } from '../src/requests/crypto/keyring.js';
import type { PayloadKeySlots } from '../src/requests/crypto/payload-key-directory.js';
import { writeEffect } from '../src/requests/intake/effects.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  createStaffCapabilityAllowAll,
  initReadyGate,
  seedBoundAccount,
  seedCatalogBasics,
  submitChannelRequest,
} from './p07-05-test-helpers.js';

async function expectFailureCode(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise;
    expect.fail(`Expected RequestFailure(${expectedCode}), but resolved`);
  } catch (error) {
    expect(error).toBeInstanceOf(RequestFailure);
    expect((error as RequestFailure).code).toBe(expectedCode);
  }
}

async function bumpRequestVersion(
  client: PoolClient,
  ring: KeyringConfig,
  staffId: string,
  requestId: string,
): Promise<number> {
  const { rows: [row] } = await client.query<{
    id: string;
    public_number: string;
    customer_id: string;
    city_id: string;
    intake_city_version_id: string;
    intake_policy_revision_id: string;
    workflow_package_id: string;
    type: string;
    status: string;
    row_version: number;
  }>(
    `UPDATE foundation.requests
        SET status = 'MANAGER_REVIEW',
            row_version = row_version + 1
      WHERE id = $1::uuid
      RETURNING id, public_number::text, customer_id, city_id, intake_city_version_id,
                intake_policy_revision_id, workflow_package_id, type, status, row_version`,
    [requestId],
  );
  if (!row) {
    throw new Error(`Missing request ${requestId}`);
  }
  await writeEffect(
    client,
    ring,
    {
      ...row,
      type: row.type as 'REPAIR',
      status: 'MANAGER_REVIEW',
      current_contact_revision_id: null,
      current_preference_revision_id: null,
      current_address_revision_id: null,
      current_appliance_revision_id: null,
      current_assessment_id: null,
    },
    {
      actor: { kind: 'STAFF', id: staffId },
      command: 'ReadyForDispatch',
      key: randomUUID(),
      target: requestId,
      match: String(row.row_version - 1),
      body: {},
    },
    randomUUID(),
    randomUUID(),
  );
  return row.row_version;
}

p07DatabaseIntegration('P07-05b request messages replay & version checks', () => {
  let fixture: P07Fixture;
  let ring: KeyringConfig;
  let keySlots: PayloadKeySlots;
  let gate: RevocationRuntimeGate;
  let audit: Awaited<ReturnType<typeof initReadyGate>>['audit'];
  let basics: Awaited<ReturnType<typeof seedCatalogBasics>>;

  beforeAll(async () => {
    fixture = await startP07Database();
    ring = createP0705Keyring();
    keySlots = createMemoryKeySlots('SYNTHETIC');
    const ready = await initReadyGate(fixture);
    gate = ready.gate;
    audit = ready.audit;
    basics = await seedCatalogBasics(fixture);
  });

  afterAll(async () => {
    await fixture.close();
  });

  it('replays SendClientMessage before If-Match version check and distinguishes IDEMPOTENCY_KEY_REUSED vs PRECONDITION_FAILED', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79992223344');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79992223344');
    const requestId = submitted.receipt.requestId;

    const page = await fixture.asRuntime((client) =>
      readGroupHistory(client, { ring, gate }, { context: account.context, cursor: null, limit: 20 }),
    );
    const requestHandle = page.items.find((i) => i.publicNumber === submitted.receipt.publicNumber)?.requestHandle;
    if (!requestHandle) {
      throw new Error('Missing requestHandle');
    }
    const clientPorts = { ring, environment: 'SYNTHETIC', gate, audit };

    const card1 = await fixture.asRuntime((client) =>
      readClientCard(client, { ring, keySlots, environment: 'SYNTHETIC', gate, audit }, { context: account.context, requestHandle }),
    );
    const etag1 = card1.etag;

    const key1 = randomUUID();
    const text1 = 'First message text';
    const first = await sendClientMessage(fixture.runtime, clientPorts, {
      context: account.context,
      requestHandle,
      ifMatch: etag1,
      text: text1,
      idempotencyKey: key1,
    });
    expect(first.replayed).toBe(false);
    expect(first.requestVersion).toBe(1);

    // Same key -> replay
    const sameReplay = await sendClientMessage(fixture.runtime, clientPorts, {
      context: account.context,
      requestHandle,
      ifMatch: etag1,
      text: text1,
      idempotencyKey: key1,
    });
    expect(sameReplay).toEqual({
      messageId: first.messageId,
      taskId: first.taskId,
      replayed: true,
      requestVersion: 1,
    });

    // Different key with same text -> creates a second message
    const keySecond = randomUUID();
    const second = await sendClientMessage(fixture.runtime, clientPorts, {
      context: account.context,
      requestHandle,
      ifMatch: etag1,
      text: text1,
      idempotencyKey: keySecond,
    });
    expect(second.replayed).toBe(false);
    expect(second.messageId).not.toBe(first.messageId);

    // Bump request row_version and cardETag
    const v2 = await fixture.asRuntime((client) => bumpRequestVersion(client, ring, fixture.staffId, requestId));
    expect(v2).toBe(2);
    const card2 = await fixture.asRuntime((client) =>
      readClientCard(client, { ring, keySlots, environment: 'SYNTHETIC', gate, audit }, { context: account.context, requestHandle }),
    );
    const etag2 = card2.etag;
    expect(etag2).not.toBe(etag1);

    // Round 7: replay with original key1 + original etag1 + original text1 succeeds (NOT 412)
    const replayAfterBump = await sendClientMessage(fixture.runtime, clientPorts, {
      context: account.context,
      requestHandle,
      ifMatch: etag1,
      text: text1,
      idempotencyKey: key1,
    });
    expect(replayAfterBump).toEqual({
      messageId: first.messageId,
      taskId: first.taskId,
      replayed: true,
      requestVersion: 1,
    });

    // Same key1 + different text -> 409 IDEMPOTENCY_KEY_REUSED
    await expectFailureCode(
      sendClientMessage(fixture.runtime, clientPorts, {
        context: account.context,
        requestHandle,
        ifMatch: etag1,
        text: 'Modified text',
        idempotencyKey: key1,
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );

    // Same key1 + different If-Match -> 409 IDEMPOTENCY_KEY_REUSED
    await expectFailureCode(
      sendClientMessage(fixture.runtime, clientPorts, {
        context: account.context,
        requestHandle,
        ifMatch: etag2,
        text: text1,
        idempotencyKey: key1,
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );

    // New key + stale If-Match -> 412 PRECONDITION_FAILED
    await expectFailureCode(
      sendClientMessage(fixture.runtime, clientPorts, {
        context: account.context,
        requestHandle,
        ifMatch: etag1,
        text: text1,
        idempotencyKey: randomUUID(),
      }),
      'PRECONDITION_FAILED',
    );

    // [MUST-R2-03] Existing key + empty text -> 409 IDEMPOTENCY_KEY_REUSED (not 400); stale If-Match + empty text -> 412 (not 400)
    await expectFailureCode(
      sendClientMessage(fixture.runtime, clientPorts, {
        context: account.context,
        requestHandle,
        ifMatch: etag1,
        text: '',
        idempotencyKey: key1,
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );
    await expectFailureCode(
      sendClientMessage(fixture.runtime, clientPorts, {
        context: account.context,
        requestHandle,
        ifMatch: etag1,
        text: '',
        idempotencyKey: randomUUID(),
      }),
      'PRECONDITION_FAILED',
    );
  });

  it('replays SendStaffMessage before expectedVersion check and rejects mismatched reuse or stale version', async () => {
    const account = await seedBoundAccount(fixture, ring, keySlots, '+79992223345');
    const submitted = await submitChannelRequest(fixture, ring, keySlots, basics, account.context, '+79992223345');
    const requestId = submitted.receipt.requestId;

    const staffPorts = {
      ring,
      environment: 'SYNTHETIC',
      gate,
      staffCapability: createStaffCapabilityAllowAll(new Set([fixture.cityId])),
      audit,
    };

    const staffKey1 = randomUUID();
    const staffText1 = 'Staff message at v1';
    const first = await sendStaffMessage(fixture.runtime, staffPorts, {
      staffId: fixture.staffId,
      requestId,
      text: staffText1,
      visibility: 'CLIENT',
      expectedVersion: 1,
      idempotencyKey: staffKey1,
    });
    expect(first.replayed).toBe(false);
    expect(first.requestVersion).toBe(1);

    // Bump row_version to 2
    const v2 = await fixture.asRuntime((client) => bumpRequestVersion(client, ring, fixture.staffId, requestId));
    expect(v2).toBe(2);

    // Replay with original key + expectedVersion=1 + original text succeeds (NOT 412)
    const replayAfterBump = await sendStaffMessage(fixture.runtime, staffPorts, {
      staffId: fixture.staffId,
      requestId,
      text: staffText1,
      visibility: 'CLIENT',
      expectedVersion: 1,
      idempotencyKey: staffKey1,
    });
    expect(replayAfterBump).toEqual({
      messageId: first.messageId,
      replayed: true,
      requestVersion: 1,
    });

    // Same key + different text -> 409 IDEMPOTENCY_KEY_REUSED
    await expectFailureCode(
      sendStaffMessage(fixture.runtime, staffPorts, {
        staffId: fixture.staffId,
        requestId,
        text: 'Changed staff text',
        visibility: 'CLIENT',
        expectedVersion: 1,
        idempotencyKey: staffKey1,
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );

    // Same key + different expectedVersion -> 409 IDEMPOTENCY_KEY_REUSED
    await expectFailureCode(
      sendStaffMessage(fixture.runtime, staffPorts, {
        staffId: fixture.staffId,
        requestId,
        text: staffText1,
        visibility: 'CLIENT',
        expectedVersion: 2,
        idempotencyKey: staffKey1,
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );

    // New key + stale expectedVersion=1 -> 412 PRECONDITION_FAILED
    await expectFailureCode(
      sendStaffMessage(fixture.runtime, staffPorts, {
        staffId: fixture.staffId,
        requestId,
        text: staffText1,
        visibility: 'CLIENT',
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      }),
      'PRECONDITION_FAILED',
    );

    // [MUST-R2-03] Existing key + empty text -> 409; stale expectedVersion + empty text -> 412
    await expectFailureCode(
      sendStaffMessage(fixture.runtime, staffPorts, {
        staffId: fixture.staffId,
        requestId,
        text: '',
        visibility: 'CLIENT',
        expectedVersion: 1,
        idempotencyKey: staffKey1,
      }),
      'IDEMPOTENCY_KEY_REUSED',
    );
    await expectFailureCode(
      sendStaffMessage(fixture.runtime, staffPorts, {
        staffId: fixture.staffId,
        requestId,
        text: '',
        visibility: 'CLIENT',
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      }),
      'PRECONDITION_FAILED',
    );
  });
});
