import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { cancelPhoneLink, confirmPhoneCallback, createPhoneIntake, issuePhoneLink } from
  '../src/requests/intake/preliminary.js';
import { requestRow } from '../src/requests/intake/store.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';
import { createDraftBasis, createFormSession, harness, phoneRequestWriter, refusalOf,
  sampleDraft, syntheticNumber } from './p07-preliminary-fixture.js';
import type { PreliminaryHarness } from './p07-preliminary-fixture.js';

p07DatabaseIntegration('P07-03 A3 staff phone effects', () => {
  let fixture: P07Fixture;
  let close: (() => Promise<void>) | undefined;
  let h: PreliminaryHarness;

  beforeAll(async () => {
    fixture = await startP07Database();
    close = () => fixture.close();
    h = harness(fixture, await createDraftBasis(fixture));
  });
  afterAll(async () => { await close?.(); });

  async function staffEtag(requestId: string): Promise<string> {
    const row = await fixture.asRuntime((client) => requestRow(client, requestId, false));
    if (!row) { throw new Error('Missing fixture request'); }
    return requestRepresentation('STAFF', row, true).etag;
  }

  async function phoneIntake() {
    const owner = await createFormSession(fixture);
    const created = await fixture.asRuntime((client) => createPhoneIntake(client,
      { staffId: fixture.staffId }, async (extraDetails) => {
        const writer = phoneRequestWriter(fixture, h.basis, h.ring);
        const receipt = await writer(client, {
          draft: sampleDraft(fixture, owner.consentId, h.basis.categoryId), cityId: fixture.cityId,
          sessionId: owner.sessionId, staffId: fixture.staffId, key: randomUUID(), extraDetails,
          contact: { name: 'Синтетический клиент', phone: syntheticNumber() },
        });
        return { receipt, replayed: false };
      }));
    const row = await fixture.asRuntime((client) => requestRow(client, created.requestId, false));
    if (!row?.current_contact_revision_id) { throw new Error('Missing contact fixture'); }
    return { requestId: row.id, staffId: fixture.staffId, callRef: `call-${randomUUID()}`,
      contactRevisionId: row.current_contact_revision_id, key: randomUUID(),
      ifMatch: requestRepresentation('STAFF', row, true).etag };
  }

  it('creates exactly one callback effect and keeps the original receipt on retry', async () => {
    const command = await phoneIntake();
    const confirm = (input: Parameters<typeof confirmPhoneCallback>[2] = command) => fixture.asRuntime((client) =>
      confirmPhoneCallback(client, h.ports(), input));
    expect(await refusalOf(() => confirm({ ...command, contactRevisionId: randomUUID() })))
      .toBe('PRECONDITION_FAILED');
    const first = await confirm();
    expect(first).toMatchObject({ version: 2, status: 'NEW', replayed: false });
    expect(await confirm()).toEqual({ ...first, replayed: true });
    const nextTag = await staffEtag(command.requestId);
    const sameCall = { ...command, key: randomUUID(), ifMatch: nextTag };
    expect(await confirm(sameCall)).toEqual({ ...first, replayed: true });
    expect(await confirm(sameCall)).toEqual({ ...first, replayed: true });
    expect(await refusalOf(() => confirm({ ...sameCall, callRef: 'different-call' })))
      .toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await refusalOf(() => confirm({ ...command, callRef: 'different-call' })))
      .toBe('IDEMPOTENCY_KEY_REUSED');
    const effects = await fixture.asRuntime(async (client) => (await client.query<{
      command: string; version: number; state: string; origin: boolean;
    }>(`SELECT e.command,r.version,a.state,
      EXISTS (SELECT FROM foundation.request_channel_origins o WHERE o.request_id=e.request_id) AS origin
      FROM foundation.request_events e JOIN foundation.request_command_receipts r ON r.event_id=e.id
      JOIN foundation.request_contact_attestations a ON a.event_id=e.id
      WHERE e.request_id=$1 ORDER BY r.version`, [command.requestId])).rows);
    expect(effects).toEqual([
      { command: 'CreateRepair', version: 1, state: 'MANAGER_ENTERED_UNVERIFIED', origin: false },
      { command: 'ConfirmPhoneCallback', version: 2, state: 'MANAGER_CONFIRMED_CALLBACK', origin: false },
    ]);
  });

  it('requires a current validator for new invitations and replays the invitation from its own receipt', async () => {
    const command = await phoneIntake();
    const issue = (input: Parameters<typeof issuePhoneLink>[2] = command) => fixture.asRuntime((client) =>
      issuePhoneLink(client, h.ports(), input));
    expect(await refusalOf(() => issue({ ...command, ifMatch: '"stale"' })))
      .toBe('PRECONDITION_FAILED');
    const first = await issue();
    await fixture.asRuntime((client) => confirmPhoneCallback(client, h.ports(),
      { ...command, key: randomUUID() }));
    const nextTag = await staffEtag(command.requestId);
    const second = await issue({ ...command, key: randomUUID(), ifMatch: nextTag });
    expect(second.invitationId).not.toBe(first.invitationId);
    expect(await issue()).toEqual({ ...first, token: '' });
    expect(await refusalOf(() => issue({ ...command, ifMatch: '"stale"' })))
      .toBe('IDEMPOTENCY_KEY_REUSED');
    const cancelInput = { ...command, invitationId: second.invitationId, key: randomUUID(), ifMatch: nextTag };
    const cancel = (input: Parameters<typeof cancelPhoneLink>[2] = cancelInput) => fixture.asRuntime((client) =>
      cancelPhoneLink(client, h.ports(), input));
    expect(await refusalOf(() => cancel({ ...cancelInput, ifMatch: '"stale"' })))
      .toBe('PRECONDITION_FAILED');
    const cancelled = await cancel();
    expect(cancelled).toEqual({ invitationId: second.invitationId, state: 'REVOKED',
      expiresAt: second.expiresAt });
    expect(await cancel()).toEqual(cancelled);
    expect(await issue()).toEqual({ ...first, token: '' });
  });
});
