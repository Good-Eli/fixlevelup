/**
 * P07-05a · Batch 4C · D79/D80 Stale-number prompt lifecycle & reserve impact
 * (docs/P07-05-CONTRACT.md §3.5, §3.6, §4.6, §7, §8, §10).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { P07ChannelContext, P07Provider } from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchClientHttpRequest, sendClientProblem, type ClientHistoryHttpDeps } from '../src/history/http/client-routes.js';
import { RevocationReconciler } from '../src/history/revocation/reconciler.js';
import {
  confirmNumberPrompt,
  dismissNumberPrompt,
  evaluateNumberPrompt,
  getNotificationSettings,
  qualifyInboundChannelActivity,
  setReserveNotifications,
  type EvaluateNumberPromptPorts,
} from '../src/notifications/index.js';
import { changeCrossChannelConsent, replaceNumber } from '../src/requests/identity/number-change.js';
import { actorOf, replaceNumberWithPool } from '../src/requests/identity/api.js';
import { normalizeE164, numberDigest } from '../src/requests/identity/number.js';
import { RequestFailure } from '../src/requests/intake/errors.js';
import {
  createMemoryKeySlots,
  createP0705Keyring,
  initReadyGate,
  makeProof,
  seedBoundAccount,
  seedConnection,
} from './p07-05-test-helpers.js';
import { p07DatabaseIntegration, startP07Database, type P07Fixture } from './p07-fixture.js';

async function attachEndpoint(
  fixture: P07Fixture,
  ring: ReturnType<typeof createP0705Keyring>,
  identityId: string,
  phone: string,
  provider: P07Provider,
  connectionId: string,
  ready?: Pick<Awaited<ReturnType<typeof initReadyGate>>, 'gate' | 'journal'>,
): Promise<{ readonly context: P07ChannelContext; readonly endpointId: string; readonly bindingId: string }> {
  const subject = `${provider.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const context: P07ChannelContext = {
    provider,
    connectionId,
    subject,
    displayName: 'Test Client',
    environment: 'SYNTHETIC',
  };
  const endpointId = randomUUID();
  const bindingId = randomUUID();
  const e164 = normalizeE164(phone);
  const dig = numberDigest(ring, 'SYNTHETIC', e164);

  await fixture.asRuntime(async (client) => {
    await client.query(
      `INSERT INTO foundation.channel_endpoints (id, connection_id, subject, state)
       VALUES ($1::uuid, $2::uuid, $3, 'ACTIVE')`,
      [endpointId, connectionId, subject],
    );
    const initialMode = provider === 'MAX' ? 'LOCAL_ONLY' : 'ALLOWED';
    await client.query(
      `INSERT INTO foundation.endpoint_bindings
         (id, endpoint_id, identity_id, binding_version, state, cross_channel_mode, cross_channel_basis, cross_channel_consent_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 1, 'ACTIVE', $4, $5, NULL)`,
      [bindingId, endpointId, identityId, initialMode, initialMode === 'ALLOWED' ? 'PLATFORM_UNRESTRICTED' : null],
    );
    await client.query(
      `INSERT INTO foundation.channel_proofs
         (id, connection_id, endpoint_id, method, number_digest, payload_sha256, sender_link_kind, issued_at, received_at, valid_until, state)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, clock_timestamp() - interval '1 minute', clock_timestamp() - interval '30 seconds', clock_timestamp() + interval '10 minutes', 'FRESH')`,
      [
        randomUUID(),
        connectionId,
        endpointId,
        provider === 'TG' ? 'TG_CONTACT_REQUEST' : 'MAX_BOT_CONTACT',
        dig.digest,
        createHash('sha256').update(`numchange-attach-${endpointId}`).digest('hex'),
        provider === 'TG' ? 'TG_USER_ID_MATCH' : 'MAX_BOT_HMAC',
      ],
    );
  });

  if (provider === 'MAX') {
    const { gate, journal } = ready ?? await initReadyGate(fixture);
    const { rows: [doc] } = await fixture.runtime.query<{ current_version_id: string }>(
      `SELECT current_version_id FROM foundation.legal_documents WHERE purpose = 'CROSS_CHANNEL_IDENTITY' AND kind = 'CONSENT_FORM'`,
    );
    if (!doc?.current_version_id) {
      throw new Error('Missing CROSS_CHANNEL_IDENTITY document');
    }
    await fixture.asRuntime((client) =>
      changeCrossChannelConsent(client, { ring, revocationGate: gate, revocationJournal: journal }, {
        action: 'GIVEN',
        expectedBindingVersion: 1,
        documentVersionId: doc.current_version_id,
        evidenceRef: randomUUID(),
        key: randomUUID(),
        claim: { context, proof: freshProofAfterReplace(context, phone) },
      }),
    );
  }

  return { context, endpointId, bindingId };
}

async function seedCrossChannelDocument(fixture: P07Fixture): Promise<string> {
  const documentId = randomUUID();
  const versionId = randomUUID();
  await fixture.basis(async (client) => {
    await client.query(
      `INSERT INTO foundation.legal_documents (id, purpose, kind)
       VALUES ($1::uuid, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`,
      [documentId],
    );
    const body = 'Synthetic cross-channel consent v1';
    await client.query(
      `INSERT INTO foundation.legal_document_versions
         (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
       VALUES ($1::uuid, $2::uuid, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Cross-channel', $3,
         encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'consent', 'synthetic:p07-05', $4::uuid)`,
      [versionId, documentId, body, fixture.staffId],
    );
    await client.query(
      `UPDATE foundation.legal_documents SET current_version_id = $2::uuid WHERE id = $1::uuid`,
      [documentId, versionId],
    );
  });
  return versionId;
}

function freshProofAfterReplace(context: P07ChannelContext, phone: string) {
  const now = Date.now();
  return makeProof(context, phone, {
    issuedAt: new Date(now + 1_000),
    receivedAt: new Date(now + 2_000),
  });
}

p07DatabaseIntegration('P07-05a · D79/D80 Stale-number prompt lifecycle', () => {
  const ring = createP0705Keyring();
  const keySlots = createMemoryKeySlots('SYNTHETIC');
  let fixture: P07Fixture;

  beforeAll(async () => {
    fixture = await startP07Database();
    await seedCrossChannelDocument(fixture);
  });

  afterAll(async () => {
    await fixture.close();
  });

  describe('D79/D80 evaluation cooldown, confirmation, and reserve restoration', () => {
    it('excludes old-number bot from available after Г3, shows prompt with 24h cooldown, confirms without channel_proof_consumptions, and restores reserve', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const oldPhone = '+79004440001';
      const newPhone = '+79004440002';

      const tg = await seedBoundAccount(fixture, ring, keySlots, oldPhone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, oldPhone, 'MAX', maxConn, { gate, journal });

      await setReserveNotifications(fixture.runtime, { gate, audit }, {
        context: tg.context,
        enabled: true,
        expectedVersion: 0,
      });

      // Run Г3 replaceNumber on TG
      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate, revocationJournal: journal }, {
          expectedBindingVersion: 1,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, newPhone) },
          key: randomUUID(),
        }),
      );

      // D79: MAX bot with old number no longer counted; reserve_opt_in stays true, effective = false
      const afterReplace = await fixture.asRuntime((client) =>
        getNotificationSettings(client, gate, tg.context),
      );
      expect(afterReplace).toEqual({
        reserveOptIn: true,
        available: false,
        effective: false,
        version: 1,
      });

      // First evaluateNumberPrompt shows immediately (last_shown_at IS NULL)
      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const firstPrompt = await fixture.asRuntime((client) =>
        evaluateNumberPrompt(client, evalPorts, maxEp.endpointId),
      );
      expect(firstPrompt).not.toBeNull();
      if (!firstPrompt) { throw new Error('Expected firstPrompt'); }
      expect(firstPrompt.maskedNumber).toBe('****02');

      // Second within 24h returns null
      const within24h = await fixture.asRuntime((client) =>
        evaluateNumberPrompt(client, evalPorts, maxEp.endpointId),
      );
      expect(within24h).toBeNull();

      // Simulate 24h+ passing -> shows again
      await fixture.basis(async (client) => {
        await client.query(
          `UPDATE foundation.endpoint_number_prompts
              SET last_shown_at = clock_timestamp() - interval '25 hours'
            WHERE id = $1::uuid`,
          [firstPrompt.promptId],
        );
      });
      const after24h = await fixture.asRuntime((client) =>
        evaluateNumberPrompt(client, evalPorts, maxEp.endpointId),
      );
      expect(after24h?.promptId).toBe(firstPrompt.promptId);

      // ConfirmNumberPrompt with new number -> CONFIRMED, restores reserve, no channel_proof_consumptions
      const confirmProof = freshProofAfterReplace(maxEp.context, newPhone);
      const confirmRes = await confirmNumberPrompt(fixture.runtime, { ...evalPorts, gate, revocationJournal: journal }, {
        context: maxEp.context,
        promptId: firstPrompt.promptId,
        proof: confirmProof,
      });
      expect(confirmRes).toEqual({
        promptId: firstPrompt.promptId,
        state: 'CONFIRMED',
        replayed: false,
      });

      // Repeating ConfirmNumberPrompt with the same proof is idempotent
      const replayRes = await confirmNumberPrompt(fixture.runtime, { ...evalPorts, gate, revocationJournal: journal }, {
        context: maxEp.context,
        promptId: firstPrompt.promptId,
        proof: confirmProof,
      });
      expect(replayRes).toEqual({
        promptId: firstPrompt.promptId,
        state: 'CONFIRMED',
        replayed: true,
      });

      // Does NOT insert into channel_proof_consumptions
      const { rows: consumptions } = await fixture.runtime.query(
        `SELECT cpc.proof_id
           FROM foundation.channel_proof_consumptions cpc
           JOIN foundation.channel_proofs cp ON cp.id = cpc.proof_id
          WHERE cp.payload_sha256 = $1`,
        [confirmProof.payloadSha256],
      );
      expect(consumptions).toHaveLength(0);

      // Reserve is restored (available = true, effective = true)
      const afterConfirm = await fixture.asRuntime((client) =>
        getNotificationSettings(client, gate, tg.context),
      );
      expect(afterConfirm).toEqual({
        reserveOptIn: true,
        available: true,
        effective: true,
        version: 1,
      });
    });
  });

  describe('DISMISSED and CONSENT_CHANGED', () => {
    it('stops showing after DismissNumberPrompt and preserves OPEN prompt across CONSENT_CHANGED without confirming old number', async () => {
      const { gate, journal } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const oldPhone = '+79004440003';
      const newPhone = '+79004440004';

      const tg = await seedBoundAccount(fixture, ring, keySlots, oldPhone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, oldPhone, 'MAX', maxConn, { gate, journal });

      // Run Г3 replaceNumber on TG
      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate, revocationJournal: journal }, {
          expectedBindingVersion: 1,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, newPhone) },
          key: randomUUID(),
        }),
      );

      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const prompt = await fixture.asRuntime((client) =>
        evaluateNumberPrompt(client, evalPorts, maxEp.endpointId),
      );
      expect(prompt).not.toBeNull();
      if (!prompt) { throw new Error('Expected prompt'); }

      // CONSENT_CHANGED on MAX (replaces binding_id with version 3)
      await fixture.asRuntime((client) =>
        changeCrossChannelConsent(client, { ring, revocationGate: gate, revocationJournal: journal }, {
          action: 'REVOKED',
          expectedBindingVersion: 2,
          evidenceRef: randomUUID(),
          context: maxEp.context,
          key: randomUUID(),
        }),
      );

      // Old number is NOT confirmed by CONSENT_CHANGED, and OPEN prompt is not broken
      const { rows: [curCheck] } = await fixture.runtime.query<{ current: boolean }>(
        `SELECT foundation.p07_endpoint_number_current($1::uuid, $2::uuid) AS current`,
        [maxEp.endpointId, tg.identityId],
      );
      expect(curCheck?.current).toBe(false);

      await fixture.basis(async (client) => {
        await client.query(
          `UPDATE foundation.endpoint_number_prompts
              SET last_shown_at = clock_timestamp() - interval '25 hours'
            WHERE id = $1::uuid`,
          [prompt.promptId],
        );
      });
      const stillOpen = await fixture.asRuntime((client) =>
        evaluateNumberPrompt(client, evalPorts, maxEp.endpointId),
      );
      expect(stillOpen?.promptId).toBe(prompt.promptId);

      // DismissNumberPrompt -> DISMISSED, stops further showing
      const dismissed = await dismissNumberPrompt(fixture.runtime, { gate }, {
        context: maxEp.context,
        promptId: prompt.promptId,
      });
      expect(dismissed).toEqual({ promptId: prompt.promptId, state: 'DISMISSED' });

      const afterDismiss = await fixture.asRuntime((client) =>
        evaluateNumberPrompt(client, evalPorts, maxEp.endpointId),
      );
      expect(afterDismiss).toBeNull();
    });
  });

  describe('STALE transitions on second number change or binding revocation', () => {
    it('lazily transitions OPEN and DISMISSED prompts to STALE on second number change and blocks confirmation (409 CONFLICT)', async () => {
      const { gate, journal } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn1 = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const maxConn2 = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone1 = '+79004440005';
      const phone2 = '+79004440006';
      const phone3 = '+79004440007';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone1, { provider: 'TG', connectionId: tgConn });
      const maxOpen = await attachEndpoint(fixture, ring, tg.identityId, phone1, 'MAX', maxConn1, { gate, journal });
      const maxDismissed = await attachEndpoint(fixture, ring, tg.identityId, phone1, 'MAX', maxConn2, { gate, journal });

      // First number change
      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate }, {
          expectedBindingVersion: 1,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone2) },
          key: randomUUID(),
        }),
      );

      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const pOpen = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, maxOpen.endpointId));
      const pDismissed = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, maxDismissed.endpointId));
      expect(pOpen).not.toBeNull();
      expect(pDismissed).not.toBeNull();
      if (!pOpen || !pDismissed) { throw new Error('Expected prompts'); }

      await dismissNumberPrompt(fixture.runtime, { gate }, {
        context: maxDismissed.context,
        promptId: pDismissed.promptId,
      });

      // Second number change on TG (bindingVersion is now 2)
      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate, revocationJournal: journal }, {
          expectedBindingVersion: 2,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone3) },
          key: randomUUID(),
        }),
      );

      // Confirming old OPEN prompt -> lazily expires to STALE and throws 409 CONFLICT
      await expect(
        confirmNumberPrompt(fixture.runtime, { ...evalPorts, gate, revocationJournal: journal }, {
          context: maxOpen.context,
          promptId: pOpen.promptId,
          proof: freshProofAfterReplace(maxOpen.context, phone2),
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'CONFLICT' && err.getStatus() === 409,
      );

      // Evaluating old DISMISSED prompt -> lazily expires it to STALE and creates new prompt for phone3
      const nextPrompt = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, maxDismissed.endpointId));
      expect(nextPrompt).not.toBeNull();
      expect(nextPrompt?.promptId).not.toBe(pDismissed.promptId);

      const { rows: states } = await fixture.runtime.query<{ id: string; state: string }>(
        `SELECT id, state FROM foundation.endpoint_number_prompts WHERE id IN ($1::uuid, $2::uuid)`,
        [pOpen.promptId, pDismissed.promptId],
      );
      expect(states.every((r) => r.state === 'STALE')).toBe(true);
    });

    it('lazily transitions OPEN prompt to STALE when last active binding is revoked', async () => {
      const { gate, journal } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone1 = '+79004440008';
      const phone2 = '+79004440009';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone1, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, phone1, 'MAX', maxConn, { gate, journal });

      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate }, {
          expectedBindingVersion: 1,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone2) },
          key: randomUUID(),
        }),
      );

      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const prompt = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, maxEp.endpointId));
      expect(prompt).not.toBeNull();

      // Revoke MAX binding (active version)
      await fixture.basis(async (client) => {
        await client.query(
          `UPDATE foundation.endpoint_bindings
              SET state = 'REVOKED', revoked_at = clock_timestamp(), revoke_reason = 'MANUAL_TEST'
            WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
          [maxEp.endpointId],
        );
      });

      const afterRevoke = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, maxEp.endpointId));
      expect(afterRevoke).toBeNull();

      const { rows: [row] } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.endpoint_number_prompts WHERE id = $1::uuid`,
        [prompt?.promptId],
      );
      expect(row?.state).toBe('STALE');
    });
  });

  describe('ConfirmNumberPrompt with DIFFERENT number (Tx 1 -> DISMISSED, Tx 2 -> Г3)', () => {
    it('transitions OPEN to DISMISSED in Tx 1 and runs Г3 in Tx 2; on DISMISSED does not issue extra UPDATE', async () => {
      const { gate, journal } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn1 = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const maxConn2 = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone1 = '+79004440010';
      const phone2 = '+79004440011';
      const phone3 = '+79004440012';
      const phone4 = '+79004440013';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone1, { provider: 'TG', connectionId: tgConn });
      const max1 = await attachEndpoint(fixture, ring, tg.identityId, phone1, 'MAX', maxConn1, { gate, journal });
      const max2 = await attachEndpoint(fixture, ring, tg.identityId, phone1, 'MAX', maxConn2, { gate, journal });

      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate }, {
          expectedBindingVersion: 1,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone2) },
          key: randomUUID(),
        }),
      );

      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const p1 = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, max1.endpointId));
      const p2 = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, max2.endpointId));
      expect(p1).not.toBeNull();
      expect(p2).not.toBeNull();
      if (!p1 || !p2) { throw new Error('Expected prompts'); }

      // Case 1: OPEN prompt + DIFFERENT number on MAX -> §4.3 MAX-02: the prompt is
      // DISMISSED, Step B never runs, and the answer carries the calm new-profile hint.
      // Г3 is impossible on MAX (`replaceNumber` refuses it), so `replaced` is `false`.
      const maxChangesBefore = await fixture.runtime.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM foundation.identity_number_changes WHERE endpoint_id = $1::uuid`,
        [max1.endpointId],
      );
      const res1 = await confirmNumberPrompt(fixture.runtime, { ...evalPorts, gate, revocationJournal: journal }, {
        context: max1.context,
        promptId: p1.promptId,
        proof: freshProofAfterReplace(max1.context, phone3),
      });
      expect(res1).toEqual({
        promptId: p1.promptId,
        state: 'DISMISSED',
        replaced: false,
        replayed: false,
        maxNewProfileHint: true,
      });
      // No Step B: the MAX endpoint still stands for the old number and no number-change
      // row / new period was written for it.
      const maxChangesAfter = await fixture.runtime.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM foundation.identity_number_changes WHERE endpoint_id = $1::uuid`,
        [max1.endpointId],
      );
      expect(maxChangesAfter.rows[0]?.count).toBe(maxChangesBefore.rows[0]?.count);
      expect(maxChangesAfter.rows[0]?.count).toBe('0');
      // The MAX binding keeps the version the GIVEN consent of `attachEndpoint` produced
      // (1 -> 2): Step B never touched it.
      const { rows: [max1Binding] } = await fixture.runtime.query<{ binding_version: number }>(
        `SELECT binding_version FROM foundation.endpoint_bindings
          WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`, [max1.endpointId]);
      expect(max1Binding?.binding_version).toBe(2);
      // The domain barrier itself: Г3 is refused for a MAX endpoint, both entry points.
      await expect(fixture.asRuntime((client) => replaceNumber(client,
        { ring, keySlots, revocationGate: gate, revocationJournal: journal }, {
          expectedBindingVersion: 2,
          newClaim: { context: max1.context, proof: freshProofAfterReplace(max1.context, phone4) },
          key: randomUUID(),
        }))).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'IDENTITY_CONFLICT' && err.getStatus() === 409);
      await expect(replaceNumberWithPool(fixture.runtime,
        { ring, keySlots, activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24,
          revision: 'p07-05-test' }), revocationGate: gate, staffCapability: {
          permits: () => Promise.resolve(false) } },
        actorOf(max1.context), { expectedBindingVersion: 2,
          newClaim: { context: max1.context, proof: freshProofAfterReplace(max1.context, phone4) },
          key: randomUUID() })).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'IDENTITY_CONFLICT');

      const { rows: [p1Row] } = await fixture.runtime.query<{ state: string }>(
        `SELECT state FROM foundation.endpoint_number_prompts WHERE id = $1::uuid`,
        [p1.promptId],
      );
      expect(p1Row?.state).toBe('DISMISSED');

      // Case 2: an ALREADY DISMISSED prompt on MAX answers the same calm result with
      // `replayed: true` and issues no second audit/UPDATE (§4.3 MAX-02, D80 idempotency).
      // The MAX prompt is never replaced now, so the SAME prompt row is used — that is the
      // exact state a retry of the button reaches.
      await dismissNumberPrompt(fixture.runtime, { gate }, {
        context: max2.context,
        promptId: p2.promptId,
      });

      const { rows: [beforeAudit] } = await fixture.runtime.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM foundation.audit_logs
          WHERE operation = 'P07_NUMBER_PROMPT_DISMISSED'
            AND details->>'promptId' = $1`,
        [p2.promptId],
      );
      expect(Number(beforeAudit?.count)).toBe(1);

      const res2 = await confirmNumberPrompt(fixture.runtime, { ...evalPorts, gate, revocationJournal: journal }, {
        context: max2.context,
        promptId: p2.promptId,
        proof: freshProofAfterReplace(max2.context, phone4),
      });
      // Already DISMISSED on MAX: the same calm answer, marked as a replay (§4.3 MAX-02).
      expect(res2).toEqual({
        promptId: p2.promptId,
        state: 'DISMISSED',
        replaced: false,
        replayed: true,
        maxNewProfileHint: true,
      });

      // No extra P07_NUMBER_PROMPT_DISMISSED audit/UPDATE was issued
      const { rows: [afterAudit] } = await fixture.runtime.query<{ count: string }>(
        `SELECT count(*)::text AS count
           FROM foundation.audit_logs
          WHERE operation = 'P07_NUMBER_PROMPT_DISMISSED'
            AND details->>'promptId' = $1`,
        [p2.promptId],
      );
      expect(Number(afterAudit?.count)).toBe(1);
    });
  });

  describe('identity without open period', () => {
    it('does not show prompt and rejects enabling reserve with RESERVE_UNAVAILABLE', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone = '+79004440014';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, phone, 'MAX', maxConn, { gate, journal });

      // Close the identity's only open period
      await fixture.basis(async (client) => {
        await client.query(
          `UPDATE foundation.phone_identity_numbers
              SET valid_to = clock_timestamp(), ended_reason = 'SUPERSEDED'
            WHERE id = $1::uuid`,
          [tg.numberPeriodId],
        );
      });

      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const prompt = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, maxEp.endpointId));
      expect(prompt).toBeNull();

      await expect(
        setReserveNotifications(fixture.runtime, { gate, audit }, {
          context: tg.context,
          enabled: true,
          expectedVersion: 0,
        }),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'RESERVE_UNAVAILABLE' && err.getStatus() === 409,
      );
    });
  });

  describe('[MUST-07] & [SHOULD-02] reconciler cleanliness, HTTP qualifyInboundActivity, and proof reuse conflict', () => {
    it('[MUST-07a] Г3 replaceNumberWithPool with revocationJournal leaves zero hanging PREPARED rows so RevocationReconciler succeeds without unresolved scopes', async () => {
      const { gate, journal } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone1 = '+79004440021';
      const phone2 = '+79004440022';
      const phone3 = '+79004440023';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone1, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, phone1, 'MAX', maxConn, { gate, journal });

      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate }, {
          expectedBindingVersion: 1,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone2) },
          key: randomUUID(),
        }),
      );

      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const prompt = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, maxEp.endpointId));
      expect(prompt).not.toBeNull();
      if (!prompt) {
        throw new Error('Expected prompt');
      }

      /*
       * §4.3 MAX-02: a DIFFERENT number on the MAX endpoint never starts Step B, so this
       * answer must NOT prepare a single revocation fence — that is the "zero hanging
       * PREPARED rows" half of the invariant, now asserted for the refused path.
       */
      const confirmKey = randomUUID();
      const confirmProof = freshProofAfterReplace(maxEp.context, phone3);
      const res = await confirmNumberPrompt(fixture.runtime, { ...evalPorts, revocationJournal: journal }, {
        context: maxEp.context,
        promptId: prompt.promptId,
        proof: confirmProof,
        idempotencyKey: confirmKey,
      });
      expect(res).toEqual({ promptId: prompt.promptId, state: 'DISMISSED', replaced: false,
        replayed: false, maxNewProfileHint: true });
      expect(journal.snapshot()).toEqual([]);

      // [SHOULD-R2-01] Idempotent replay after the dismissal: same calm answer, replayed.
      const resReplay = await confirmNumberPrompt(fixture.runtime, { ...evalPorts, revocationJournal: journal }, {
        context: maxEp.context,
        promptId: prompt.promptId,
        proof: confirmProof,
        idempotencyKey: confirmKey,
      });
      expect(resReplay).toEqual({ promptId: prompt.promptId, state: 'DISMISSED', replaced: false,
        replayed: true, maxNewProfileHint: true });
      expect(journal.snapshot()).toEqual([]);

      /*
       * The lawful Г3 of the SAME identity on its TG endpoint: the operation that really
       * prepares fences. `replaceNumberWithPool` must leave every prepared fence either
       * COMMITTED or ABORTED — never PREPARED — so the reconciler can settle.
       */
      const replaced = await replaceNumberWithPool(fixture.runtime,
        { ring, keySlots, activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24,
          revision: 'p07-05-test' }), revocationGate: gate, revocationJournal: journal,
          staffCapability: { permits: () => Promise.resolve(false) } },
        actorOf(tg.context), { expectedBindingVersion: 2,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone3) },
          key: randomUUID() });
      expect(replaced.bindingVersion).toBe(3);
      const entries = journal.snapshot();
      expect(entries.length).toBeGreaterThan(0);
      expect(entries.filter((entry) => entry.state === 'PREPARED')).toEqual([]);

      await new RevocationReconciler().reconcile(fixture.runtime, journal, gate);
      const { rows: [unresolved] } = await fixture.runtime.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM foundation.restore_unresolved_scopes`,
      );
      expect(Number(unresolved?.cnt ?? 0)).toBe(0);
    });

    it('[MUST-07b] qualifyInboundChannelActivity + POST /api/v1/client/number-prompts/evaluate updates last_shown_at and returns { endpointId, prompt }', async () => {
      const { gate, journal, audit } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone1 = '+79004440024';
      const phone2 = '+79004440025';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone1, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, phone1, 'MAX', maxConn, { gate, journal });

      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate }, {
          expectedBindingVersion: 1,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone2) },
          key: randomUUID(),
        }),
      );

      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const deps: ClientHistoryHttpDeps = {
        pool: fixture.runtime,
        ring,
        keySlots,
        environment: 'SYNTHETIC',
        gate,
        audit,
        journal,
        activityPolicy: () => ({ inactivityDays: 180, absoluteMonths: 24, months: 24, revision: 'p07-05-test' }),
        resolveChannelContext: () => maxEp.context,
        clientNotifications: {
          getNotificationSettings: (client, ctx) => getNotificationSettings(client, gate, ctx),
          setReserveNotifications: (input) => setReserveNotifications(fixture.runtime, { gate, audit }, input),
          qualifyInboundActivity: (ctx) => qualifyInboundChannelActivity(fixture.runtime, evalPorts, ctx),
          confirmNumberPrompt: (input) =>
            confirmNumberPrompt(fixture.runtime, { ...evalPorts, revocationJournal: journal }, input),
          dismissNumberPrompt: (input) => dismissNumberPrompt(fixture.runtime, { gate }, input),
        },
      };

      let statusCode = 200;
      const headersMap = new Map<string, string>();
      let rawBody = '';
      const req = {
        method: 'POST',
        url: '/api/v1/client/number-prompts/evaluate',
        headers: {},
        body: {},
      } as unknown as IncomingMessage & { body?: unknown };
      const res = {
        get statusCode() { return statusCode; },
        set statusCode(v: number) { statusCode = v; },
        get headersSent() { return false; },
        destroyed: false,
        setHeader(name: string, value: string | number | readonly string[]) {
          headersMap.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
        },
        end(chunk?: string | Buffer) {
          if (chunk !== undefined) {
            rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
          }
        },
      } as unknown as ServerResponse;

      try {
        await dispatchClientHttpRequest(deps, req, res);
      } catch (error) {
        sendClientProblem(res, error);
      }

      expect(statusCode).toBe(200);
      const parsed = JSON.parse(rawBody) as {
        data: { endpointId: string; prompt: { promptId: string; maskedNumber: string } | null };
      };
      expect(parsed.data.endpointId).toBe(maxEp.endpointId);
      expect(parsed.data.prompt).not.toBeNull();
      expect(parsed.data.prompt?.promptId).toBeDefined();

      const { rows: [promptRow] } = await fixture.runtime.query<{ last_shown_at: Date | null }>(
        `SELECT last_shown_at FROM foundation.endpoint_number_prompts WHERE id = $1::uuid`,
        [parsed.data.prompt?.promptId],
      );
      expect(promptRow?.last_shown_at).not.toBeNull();

      // [SHOULD-R3-01 / SHOULD-R3-04] Non-UUID :promptId -> 404 NOT_FOUND (no 22P02); pre-buffered body > 64KiB -> 413.
      const runHttp = async (method: string, url: string, body: unknown): Promise<{ status: number; parsed: Record<string, unknown> }> => {
        let code = 200;
        let out = '';
        const httpReq = {
          method,
          url,
          headers: { 'idempotency-key': randomUUID() },
          body,
        } as unknown as IncomingMessage & { body?: unknown };
        const httpRes = {
          get statusCode() { return code; },
          set statusCode(v: number) { code = v; },
          get headersSent() { return false; },
          destroyed: false,
          setHeader: () => undefined,
          end(chunk?: string | Buffer) {
            if (chunk !== undefined) {
              out += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
            }
          },
        } as unknown as ServerResponse;
        try {
          await dispatchClientHttpRequest(deps, httpReq, httpRes);
        } catch (error) {
          sendClientProblem(httpRes, error);
        }
        return { status: code, parsed: JSON.parse(out) as Record<string, unknown> };
      };

      const badPromptConfirm = await runHttp('POST', '/api/v1/client/number-prompts/not-a-uuid/confirm', {});
      expect(badPromptConfirm.status).toBe(404);
      const badPromptDismiss = await runHttp('POST', '/api/v1/client/number-prompts/not-a-uuid/dismiss', {});
      expect(badPromptDismiss.status).toBe(404);
      const tooBigBody = await runHttp('PUT', '/api/v1/client/notification-settings', Buffer.alloc(65 * 1024));
      expect(tooBigBody.status).toBe(413);

      // [NIT] Semantic P05DecodeError on OPEN prompt -> 422; invalidBody on CONFIRMED prompt -> 409 CONFLICT
      const openPromptId = parsed.data.prompt?.promptId;
      if (!openPromptId) { throw new Error('Expected openPromptId'); }
      const semanticProof = makeProof(maxEp.context, phone2);
      const semanticConfirm = await runHttp('POST', `/api/v1/client/number-prompts/${openPromptId}/confirm`, {
        proof: { ...semanticProof, method: 'VK_MINIAPP_CONTACT' },
      });
      expect(semanticConfirm.status).toBe(422);

      await confirmNumberPrompt(
        fixture.runtime,
        { ...evalPorts, revocationJournal: journal },
        { context: maxEp.context, promptId: openPromptId, proof: freshProofAfterReplace(maxEp.context, phone2) },
      );
      const invalidAfterConfirm = await runHttp('POST', `/api/v1/client/number-prompts/${openPromptId}/confirm`, Buffer.from('{bad-json'));
      expect(invalidAfterConfirm.status).toBe(409);
    });

    it('[SHOULD-02] presenting the same channel_proofs payload/row on a second prompt returns 409 CONFLICT (never 500 23505)', async () => {
      const { gate, journal } = await initReadyGate(fixture);
      const tgConn = await seedConnection(fixture, 'TG', 'SYNTHETIC');
      const maxConn = await seedConnection(fixture, 'MAX', 'SYNTHETIC');
      const phone1 = '+79004440026';
      const phone2 = '+79004440027';
      const phone3 = '+79004440028';

      const tg = await seedBoundAccount(fixture, ring, keySlots, phone1, { provider: 'TG', connectionId: tgConn });
      const maxEp = await attachEndpoint(fixture, ring, tg.identityId, phone1, 'MAX', maxConn, { gate, journal });

      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate }, {
          expectedBindingVersion: 1,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone2) },
          key: randomUUID(),
        }),
      );

      const evalPorts: EvaluateNumberPromptPorts = { ring, keySlots, environment: 'SYNTHETIC', gate };
      const prompt1 = await fixture.asRuntime((client) => evaluateNumberPrompt(client, evalPorts, maxEp.endpointId));
      expect(prompt1).not.toBeNull();
      if (!prompt1) {
        throw new Error('Expected prompt1');
      }

      const futureTs = Date.now() + 10_000;
      const sharedProof = makeProof(maxEp.context, phone2, {
        issuedAt: new Date(futureTs),
        receivedAt: new Date(futureTs),
      });

      const firstConfirm = await confirmNumberPrompt(
        fixture.runtime,
        { ...evalPorts, revocationJournal: journal },
        { context: maxEp.context, promptId: prompt1.promptId, proof: sharedProof },
      );
      expect(firstConfirm).toEqual({ promptId: prompt1.promptId, state: 'CONFIRMED', replayed: false });

      // Trigger a second number_change_id back to phone2 and insert a fresh prompt2 for maxEp
      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate }, {
          expectedBindingVersion: 2,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone3) },
          key: randomUUID(),
        }),
      );
      await fixture.asRuntime((client) =>
        replaceNumber(client, { ring, keySlots, revocationGate: gate }, {
          expectedBindingVersion: 3,
          newClaim: { context: tg.context, proof: freshProofAfterReplace(tg.context, phone2) },
          key: randomUUID(),
        }),
      );

      const prompt2Id = randomUUID();
      await fixture.migrator.query(
        `INSERT INTO foundation.endpoint_number_prompts
           (id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id)
         SELECT $1::uuid, $2::uuid, b.id, $3::uuid, c.id, c.new_number_id
           FROM foundation.endpoint_bindings b
           JOIN LATERAL (
             SELECT id, new_number_id
               FROM foundation.identity_number_changes
              WHERE identity_id = $3::uuid
              ORDER BY changed_at DESC, id DESC
              LIMIT 1
           ) c ON true
          WHERE b.endpoint_id = $2::uuid AND b.state = 'ACTIVE'`,
        [prompt2Id, maxEp.endpointId, tg.identityId],
      );

      await expect(
        confirmNumberPrompt(
          fixture.runtime,
          { ...evalPorts, revocationJournal: journal },
          { context: maxEp.context, promptId: prompt2Id, proof: sharedProof },
        ),
      ).rejects.toSatisfy((err: unknown) =>
        err instanceof RequestFailure && err.code === 'CONFLICT' && err.getStatus() === 409,
      );
    });
  });
});
