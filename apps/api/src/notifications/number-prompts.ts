/**
 * P07-05a · Stale-number prompt lifecycle (`D80`, R3-M1, R3-M2, E5)
 * (docs/P07-05-CONTRACT.md §3.6, §4.6, §8).
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { P07ChannelContext, P07ChannelProof } from '@fixlevelup/p03-contracts/p07';
import { recordAuditInTx } from '../history/access/audit.js';
import type { RevocationRuntimeGate } from '../history/revocation/reconciler.js';
import type { KeyringConfig } from '../requests/crypto/keyring.js';
import { openManagedPayload } from '../requests/crypto/payload-cipher.js';
import type { PayloadKeySlots } from '../requests/crypto/payload-key-directory.js';
import {
  actorOf,
  replaceNumberWithPool,
  type ContinuationApiPorts,
} from '../requests/identity/api.js';
import {
  channelActorScope,
  findCommandResult,
  journalKey,
  lockContinuationEndpoint,
  type ContinuationPorts,
} from '../requests/identity/continuation.js';
import { channelActivityPolicy } from '../requests/intake/channel-policy.js';
import type { ReplaceNumberResult } from '../requests/identity/number-change.js';
import {
  lockChannelEndpoint,
  recordProof,
  requireProof,
  touchChannelEndpoint,
} from '../requests/intake/channel.js';
import { deny } from '../requests/intake/errors.js';
import { hasChannelConnectionControls, readConnectionGate } from '../requests/intake/channel-availability.js';
import {
  assertConnectionLocksCover,
  lockChannelEndpointsShare,
  lockEndpointBindingsAndPeriodsShare,
  lockIdentitiesExclusive,
  withStableConnectionLocks,
} from './locks.js';

export interface EvaluateNumberPromptPorts {
  readonly ring: KeyringConfig;
  readonly keySlots: PayloadKeySlots;
  readonly environment: string;
  readonly gate: RevocationRuntimeGate;
}

export interface EvaluatedNumberPrompt {
  readonly promptId: string;
  readonly maskedNumber: string;
}

export interface CurrentNumberPrompt {
  readonly promptId: string;
  readonly state: 'OPEN' | 'DISMISSED';
  readonly isDue: boolean;
  readonly maskedNumber: string;
}

export interface CurrentNumberPromptResult {
  readonly prompt: CurrentNumberPrompt | null;
}

export interface ConfirmNumberPromptPorts extends EvaluateNumberPromptPorts {
  readonly activityPolicy?: ContinuationPorts['activityPolicy'];
  readonly ownership?: ContinuationPorts['ownership'];
  readonly revocationJournal?: ContinuationPorts['revocationJournal'];
  readonly onRevocationPrepared?: ContinuationPorts['onRevocationPrepared'];
}

export type ConfirmNumberPromptResult =
  | { readonly promptId: string; readonly state: 'CONFIRMED'; readonly replayed: boolean }
  | ({
      readonly promptId: string;
      readonly state: 'DISMISSED';
      readonly replaced: true;
      readonly replayed: boolean;
    } & Pick<ReplaceNumberResult, 'bindingVersion' | 'changedAt'>)
  /*
   * §4.3 (`MAX-02`, `MAX-P1-2`): a DIFFERENT number presented on a MAX endpoint is never a
   * Г3 replacement — MAX cannot change the phone of an existing account. The prompt is
   * dismissed, no Step B runs, and the caller gets the calm "new MAX profile" hint.
   * `replayed` is mandatory on every path so a retry is always distinguishable.
   */
  | {
      readonly promptId: string;
      readonly state: 'DISMISSED';
      readonly replaced: false;
      readonly replayed: boolean;
      readonly maxNewProfileHint: true;
    };

export interface DismissNumberPromptResult {
  readonly promptId: string;
  readonly state: 'DISMISSED';
}

interface PromptRow {
  readonly id: string;
  readonly endpoint_id: string;
  readonly binding_id: string;
  readonly identity_id: string;
  readonly number_change_id: string;
  readonly number_period_id: string;
  readonly state: 'OPEN' | 'CONFIRMED' | 'DISMISSED' | 'STALE';
  readonly proof_id: string | null;
}

interface ActiveContext {
  readonly connectionId: string;
  readonly endpointId: string;
  readonly bindingId: string;
  readonly bindingVersion: number;
  readonly identityId: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Masks all digits of `e164` except the last two (e.g. `****67`). */
export function maskLastTwoDigits(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  const tail = digits.length >= 2 ? digits.slice(-2) : e164.slice(-2);
  return `****${tail}`;
}

/**
 * Lazily transitions `OPEN`/`DISMISSED` prompts of `endpointId` to `STALE` when
 * their target period is closed or no `ACTIVE` binding exists for `(endpointId, prompt.identity_id)`.
 * Returns the set of prompt IDs that became `STALE` in this call.
 */
export async function lazilyExpireStalePrompts(
  client: PoolClient,
  endpointId: string,
  identityId?: string | null,
): Promise<ReadonlySet<string>> {
  const { rows: staleRows } = await client.query<{
    id: string;
    identity_id: string;
    number_change_id: string;
    number_period_id: string;
    state: 'OPEN' | 'DISMISSED';
  }>(
    `SELECT p.id, p.identity_id, p.number_change_id, p.number_period_id, p.state
       FROM foundation.endpoint_number_prompts p
       JOIN foundation.phone_identity_numbers pin ON pin.id = p.number_period_id
      WHERE p.endpoint_id = $1::uuid
        AND p.state IN ('OPEN', 'DISMISSED')
        AND (
          pin.valid_to IS NOT NULL
          OR NOT EXISTS (
            SELECT 1
              FROM foundation.endpoint_bindings eb
             WHERE eb.endpoint_id = p.endpoint_id
               AND eb.identity_id = p.identity_id
               AND eb.state = 'ACTIVE'
          )
        )
      ORDER BY p.id ASC
      FOR UPDATE OF p`,
    [endpointId],
  );

  const expiredIds = new Set<string>();
  for (const row of staleRows) {
    const auditId = await recordAuditInTx(client, 'P07_NUMBER_PROMPT_STALE', randomUUID(), {
      promptId: row.id,
      endpointId,
      identityId: row.identity_id,
      triggeredByIdentityId: identityId ?? null,
      numberChangeId: row.number_change_id,
      numberPeriodId: row.number_period_id,
      previousState: row.state,
    });
    await client.query(
      `UPDATE foundation.endpoint_number_prompts
          SET state = 'STALE',
              audit_id = $2::uuid
        WHERE id = $1::uuid
          AND state IN ('OPEN', 'DISMISSED')`,
      [row.id, auditId],
    );
    expiredIds.add(row.id);
  }
  return expiredIds;
}

export async function readAndMaskIdentityPhone(
  client: PoolClient,
  ports: EvaluateNumberPromptPorts,
  identityId: string,
  expectedPeriodId: string,
): Promise<string> {
  const { rows: [cell] } = await client.query<{
    id: string;
    number_nonce: Buffer;
    number_cipher: Buffer;
    number_tag: Buffer;
    aad_context: string;
  }>(
    `SELECT id, number_nonce, number_cipher, number_tag, aad_context
       FROM foundation.p07_read_identity_phone_cell($1::uuid)`,
    [identityId],
  );
  if (!cell || cell.id !== expectedPeriodId) {
    return deny('DEPENDENCY_UNAVAILABLE');
  }

  const ref = {
    environment: ports.environment,
    requestId: identityId,
    cellId: cell.id,
    kind: 'IDENTITY_PHONE' as const,
    revision: 1,
  };
  const wrap = await ports.keySlots.read(ref);
  let plaintext: Buffer | undefined;
  try {
    plaintext = openManagedPayload(
      ref,
      ports.ring,
      {
        nonce: cell.number_nonce,
        ciphertext: cell.number_cipher,
        authTag: cell.number_tag,
        aadContext: cell.aad_context,
      },
      wrap,
    );
    const parsed = JSON.parse(plaintext.toString('utf8')) as { number?: unknown };
    if (typeof parsed.number !== 'string') {
      return deny('DEPENDENCY_UNAVAILABLE');
    }
    return maskLastTwoDigits(parsed.number);
  } finally {
    plaintext?.fill(0);
  }
}

async function evaluateNumberPromptUnderConnectionLock(
  client: PoolClient,
  ports: EvaluateNumberPromptPorts,
  endpointId: string,
  options?: { readonly skipEndpointShareLock?: boolean },
): Promise<EvaluatedNumberPrompt | null> {
  let epState: { ep_state: string; cc_state: string; cc_maintenance: boolean } | undefined;
  let binding: { id: string; identity_id: string } | undefined;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await client.query('SAVEPOINT p07_eval_prompt_id');
    try {
      const { rows: [bindingHint] } = await client.query<{ id: string; identity_id: string }>(
        `SELECT id, identity_id
           FROM foundation.endpoint_bindings
          WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
        [endpointId],
      );
      const { rows: promptIdentityHints } = await client.query<{ identity_id: string }>(
        `SELECT DISTINCT identity_id
           FROM foundation.endpoint_number_prompts
          WHERE endpoint_id = $1::uuid AND state IN ('OPEN', 'DISMISSED')`,
        [endpointId],
      );
      const hintIdentityIds = [
        ...(bindingHint ? [bindingHint.identity_id] : []),
        ...promptIdentityHints.map((r) => r.identity_id),
      ];
      const hintSet = new Set(hintIdentityIds);

      if (!options?.skipEndpointShareLock) {
        await lockChannelEndpointsShare(client, [endpointId]);
      }
      await lockEndpointBindingsAndPeriodsShare(client, hintIdentityIds, [endpointId]);
      await lockIdentitiesExclusive(client, hintIdentityIds);

      const hasControls = await hasChannelConnectionControls(client);
      const { rows: [lockedEpState] } = await client.query<{ ep_state: string; cc_state: string; cc_maintenance: boolean }>(
        `SELECT ce.state AS ep_state, cc.state AS cc_state, ${hasControls ? 'coalesce(ctl.maintenance, false)' : 'false'} AS cc_maintenance
           FROM foundation.channel_endpoints ce
           JOIN foundation.channel_connections cc ON cc.id = ce.connection_id
           ${hasControls ? 'LEFT JOIN foundation.channel_connection_controls ctl ON ctl.connection_id = cc.id' : ''}
          WHERE ce.id = $1::uuid`,
        [endpointId],
      );
      const { rows: [lockedBinding] } = await client.query<{ id: string; identity_id: string }>(
        `SELECT id, identity_id
           FROM foundation.endpoint_bindings
          WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
        [endpointId],
      );
      const { rows: promptIdentityRows } = await client.query<{ identity_id: string }>(
        `SELECT DISTINCT identity_id
           FROM foundation.endpoint_number_prompts
          WHERE endpoint_id = $1::uuid AND state IN ('OPEN', 'DISMISSED')`,
        [endpointId],
      );

      const missingBindingId = lockedBinding !== undefined && !hintSet.has(lockedBinding.identity_id);
      const missingPromptId = promptIdentityRows.some((r) => !hintSet.has(r.identity_id));
      if ((missingBindingId || missingPromptId) && attempt === 0) {
        await client.query('ROLLBACK TO SAVEPOINT p07_eval_prompt_id');
        continue;
      }
      if (missingBindingId || missingPromptId) {
        return deny('CONFLICT');
      }

      epState = lockedEpState;
      binding = lockedBinding;
      await client.query('RELEASE SAVEPOINT p07_eval_prompt_id');
      break;
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT p07_eval_prompt_id').catch(() => undefined);
      throw error;
    }
  }

  await lazilyExpireStalePrompts(client, endpointId, binding?.identity_id ?? null);

  // P07-06 §4.4 п.6: no prompt is evaluated for a connection in maintenance.
  if (!epState || epState.ep_state !== 'ACTIVE' || epState.cc_state !== 'ACTIVE' || epState.cc_maintenance || !binding) {
    return null;
  }

  if (await ports.gate.hasUnresolvedScope(client, 'BINDING', binding.id)) {
    return null;
  }

  const { rows: [candidate] } = await client.query<{
    period_id: string;
    number_change_id: string;
    is_current: boolean;
  }>(
    `SELECT pin.id AS period_id,
            inc.id AS number_change_id,
            foundation.p07_endpoint_number_current($1::uuid, $2::uuid) AS is_current
       FROM foundation.phone_identity_numbers pin
       JOIN foundation.identity_number_changes inc
         ON inc.new_number_id = pin.id
        AND inc.identity_id = pin.identity_id
      WHERE pin.identity_id = $2::uuid
        AND pin.valid_to IS NULL`,
    [endpointId, binding.identity_id],
  );
  if (!candidate || candidate.is_current) {
    return null;
  }

  if (await ports.gate.hasUnresolvedScope(client, 'NUMBER', candidate.period_id)) {
    return null;
  }

  await client.query(
    `INSERT INTO foundation.endpoint_number_prompts
       (id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid)
     ON CONFLICT (endpoint_id, number_change_id) WHERE state <> 'STALE' DO NOTHING`,
    [randomUUID(), endpointId, binding.id, binding.identity_id, candidate.number_change_id, candidate.period_id],
  );

  const { rows: [prompt] } = await client.query<{
    id: string;
    state: 'OPEN' | 'CONFIRMED' | 'DISMISSED' | 'STALE';
    is_due: boolean;
  }>(
    `SELECT id,
            state,
            (last_shown_at IS NULL OR last_shown_at <= pg_catalog.clock_timestamp() - interval '24 hours') AS is_due
       FROM foundation.endpoint_number_prompts
      WHERE endpoint_id = $1::uuid
        AND number_change_id = $2::uuid
        AND state <> 'STALE'
        FOR UPDATE`,
    [endpointId, candidate.number_change_id],
  );
  if (!prompt || prompt.state !== 'OPEN' || !prompt.is_due) {
    return null;
  }

  const maskedNumber = await readAndMaskIdentityPhone(
    client,
    ports,
    binding.identity_id,
    candidate.period_id,
  );

  await client.query(
    `UPDATE foundation.endpoint_number_prompts
        SET last_shown_at = pg_catalog.clock_timestamp()
      WHERE id = $1::uuid
        AND state = 'OPEN'`,
    [prompt.id],
  );

  return { promptId: prompt.id, maskedNumber };
}

/**
 * Read-only D80 prompt lookup for the client profile / reload path (§3).
 * Never inserts a prompt row and never mutates `last_shown_at`, preserving
 * both `OPEN` and `DISMISSED` prompts across page reloads.
 */
export async function readCurrentNumberPrompt(
  client: PoolClient,
  ports: EvaluateNumberPromptPorts,
  context: P07ChannelContext,
): Promise<CurrentNumberPromptResult> {
  await ports.gate.assertRuntimeReady(client);

  return withStableConnectionLocks(
    client,
    [context.connectionId],
    async (lockedConnectionIds): Promise<CurrentNumberPromptResult> => {
      assertConnectionLocksCover(lockedConnectionIds, [context.connectionId]);
      const actor = await lockPromptActorContext(client, ports.gate, context);

      const { rows: [candidate] } = await client.query<{
        period_id: string;
        number_change_id: string;
        is_current: boolean;
      }>(
        `SELECT pin.id AS period_id,
                inc.id AS number_change_id,
                foundation.p07_endpoint_number_current($1::uuid, $2::uuid) AS is_current
           FROM foundation.phone_identity_numbers pin
           JOIN foundation.identity_number_changes inc
             ON inc.new_number_id = pin.id
            AND inc.identity_id = pin.identity_id
          WHERE pin.identity_id = $2::uuid
            AND pin.valid_to IS NULL`,
        [actor.endpointId, actor.identityId],
      );
      if (!candidate || candidate.is_current) {
        return { prompt: null };
      }

      if (await ports.gate.hasUnresolvedScope(client, 'NUMBER', candidate.period_id)) {
        return { prompt: null };
      }

      const { rows: [prompt] } = await client.query<{
        id: string;
        state: 'OPEN' | 'DISMISSED';
        is_due: boolean;
      }>(
        `SELECT id,
                state,
                (last_shown_at IS NULL OR last_shown_at <= pg_catalog.clock_timestamp() - interval '24 hours') AS is_due
           FROM foundation.endpoint_number_prompts
          WHERE endpoint_id = $1::uuid
            AND number_change_id = $2::uuid
            AND state IN ('OPEN', 'DISMISSED')
          LIMIT 1`,
        [actor.endpointId, candidate.number_change_id],
      );
      if (!prompt) {
        return { prompt: null };
      }

      const maskedNumber = await readAndMaskIdentityPhone(
        client,
        ports,
        actor.identityId,
        candidate.period_id,
      );
      return {
        prompt: {
          promptId: prompt.id,
          state: prompt.state,
          isDue: prompt.is_due,
          maskedNumber,
        },
      };
    },
    { savepointName: 'p07_read_num_prompt' },
  );
}

/**
 * Evaluates whether `endpointId` should be shown a D80 stale-number prompt in the current transaction.
 * Acquires §4.6 locks, lazily expires stale prompts, creates/reuses the prompt row, and enforces
 * the 24-hour display cooldown (`last_shown_at IS NULL` or older than 24h).
 */
export async function evaluateNumberPrompt(
  client: PoolClient,
  ports: EvaluateNumberPromptPorts,
  endpointId: string,
): Promise<EvaluatedNumberPrompt | null> {
  await ports.gate.assertRuntimeReady(client);

  const { rows: [epPeek] } = await client.query<{ connection_id: string }>(
    `SELECT connection_id FROM foundation.channel_endpoints WHERE id = $1::uuid`,
    [endpointId],
  );
  if (!epPeek) {
    return null;
  }

  return withStableConnectionLocks(
    client,
    [epPeek.connection_id],
    async (lockedConnectionIds) => {
      assertConnectionLocksCover(lockedConnectionIds, [epPeek.connection_id]);
      return evaluateNumberPromptUnderConnectionLock(client, ports, endpointId);
    },
    { savepointName: 'p07_eval_num_prompt' },
  );
}

/**
 * Qualifies inbound channel activity for `context`, touches `last_seen_at`, and evaluates
 * whether a D80 stale-number prompt should be shown (§3.6, §4.6).
 */
export async function qualifyInboundChannelActivity(
  pool: Pick<Pool, 'connect'>,
  ports: EvaluateNumberPromptPorts,
  context: P07ChannelContext,
): Promise<{ readonly endpointId: string; readonly prompt: EvaluatedNumberPrompt | null }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    const result = await withStableConnectionLocks(
      client,
      [context.connectionId],
      async (lockedConnectionIds) => {
        assertConnectionLocksCover(lockedConnectionIds, [context.connectionId]);

        // P07-06 §4.4 п.6: under (2) SHARED; maintenance closes the gate like SUSPENDED.
      const conn = await readConnectionGate(client, context.connectionId);
      if (
        !conn ||
        conn.state !== 'ACTIVE' ||
        conn.maintenance ||
          conn.provider !== context.provider ||
          conn.environment !== context.environment
        ) {
          return deny('CHANNEL_NOT_READY');
        }

        await lockContinuationEndpoint(client, context);
        const endpoint = await lockChannelEndpoint(client, {
          id: randomUUID(),
          connectionId: conn.id,
          subject: context.subject,
        });
        await touchChannelEndpoint(client, endpoint.id);

        const prompt = await evaluateNumberPromptUnderConnectionLock(client, ports, endpoint.id, {
          skipEndpointShareLock: true,
        });
        return { endpointId: endpoint.id, prompt };
      },
      { savepointName: 'p07_qualify_inbound_activity' },
    );

    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function lockPromptActorContext(
  client: PoolClient,
  gate: RevocationRuntimeGate,
  context: P07ChannelContext,
): Promise<ActiveContext> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await client.query('SAVEPOINT p07_prompt_actor_ctx');
    try {
      // P07-06 §4.4 п.6: under (2) SHARED; maintenance closes the gate like SUSPENDED.
      const connHint = await readConnectionGate(client, context.connectionId);
      if (
        !connHint ||
        connHint.state !== 'ACTIVE' ||
        connHint.maintenance ||
        connHint.provider !== context.provider ||
        connHint.environment !== context.environment
      ) {
        return deny('NOT_FOUND');
      }

      const { rows: [epPeek] } = await client.query<{ id: string; state: string }>(
        `SELECT id, state
           FROM foundation.channel_endpoints
          WHERE connection_id = $1::uuid AND subject = $2`,
        [connHint.id, context.subject],
      );
      if (!epPeek || epPeek.state !== 'ACTIVE') {
        return deny('NOT_FOUND');
      }

      const { rows: [bindingHint] } = await client.query<{
        id: string;
        identity_id: string;
        binding_version: number;
      }>(
        `SELECT id, identity_id, binding_version
           FROM foundation.endpoint_bindings
          WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
        [epPeek.id],
      );
      if (!bindingHint) {
        return deny('NOT_FOUND');
      }

      await lockChannelEndpointsShare(client, [epPeek.id]);
      await lockEndpointBindingsAndPeriodsShare(client, [bindingHint.identity_id], [epPeek.id]);
      await lockIdentitiesExclusive(client, [bindingHint.identity_id]);

      // P07-06 §4.4 п.6: under (2) SHARED; maintenance closes the gate like SUSPENDED.
      const conn = await readConnectionGate(client, context.connectionId);
      if (
        !conn ||
        conn.state !== 'ACTIVE' ||
        conn.maintenance ||
        conn.provider !== context.provider ||
        conn.environment !== context.environment
      ) {
        return deny('NOT_FOUND');
      }

      const { rows: [endpoint] } = await client.query<{ id: string; state: string }>(
        `SELECT id, state
           FROM foundation.channel_endpoints
          WHERE connection_id = $1::uuid AND subject = $2`,
        [conn.id, context.subject],
      );
      if (!endpoint || endpoint.state !== 'ACTIVE' || endpoint.id !== epPeek.id) {
        return deny('NOT_FOUND');
      }

      const { rows: [binding] } = await client.query<{
        id: string;
        identity_id: string;
        binding_version: number;
      }>(
        `SELECT id, identity_id, binding_version
           FROM foundation.endpoint_bindings
          WHERE endpoint_id = $1::uuid AND state = 'ACTIVE'`,
        [endpoint.id],
      );
      if (!binding) {
        return deny('NOT_FOUND');
      }

      if (binding.identity_id !== bindingHint.identity_id) {
        if (attempt === 0) {
          await client.query('ROLLBACK TO SAVEPOINT p07_prompt_actor_ctx');
          continue;
        }
        return deny('CONFLICT');
      }

      await gate.assertScopeResolved(client, 'BINDING', binding.id, 'NOT_FOUND');
      const { rows: unresolvedNumbers } = await client.query(
        `SELECT 1
           FROM foundation.phone_identity_numbers pin
           JOIN foundation.restore_unresolved_scopes u
             ON u.scope_kind = 'NUMBER'
            AND u.scope_id = pin.id
          WHERE pin.identity_id = $1::uuid
            AND pin.valid_to IS NULL
          LIMIT 1`,
        [binding.identity_id],
      );
      if (unresolvedNumbers.length > 0) {
        return deny('NOT_READY');
      }

      await client.query('RELEASE SAVEPOINT p07_prompt_actor_ctx');
      return {
        connectionId: conn.id,
        endpointId: endpoint.id,
        bindingId: binding.id,
        bindingVersion: binding.binding_version,
        identityId: binding.identity_id,
      };
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT p07_prompt_actor_ctx').catch(() => undefined);
      throw error;
    }
  }
  return deny('CONFLICT');
}

/**
 * Confirms or replaces the endpoint's phone number in response to a D80 prompt (§3.6).
 * Uses two separate transactions when replacing the number so §4.6 lock ordering is never violated.
 */
export async function confirmNumberPrompt(
  pool: Pick<Pool, 'connect'>,
  ports: ConfirmNumberPromptPorts,
  input: {
    readonly context: P07ChannelContext;
    readonly promptId: string;
    readonly proof?: P07ChannelProof;
    readonly idempotencyKey?: string;
    readonly invalidBody?: boolean;
    readonly semanticBody?: boolean;
  },
): Promise<ConfirmNumberPromptResult> {
  type Tx1Outcome =
    | { readonly kind: 'STALE_CONFLICT' }
    | { readonly kind: 'CONFIRMED'; readonly result: ConfirmNumberPromptResult }
    | { readonly kind: 'REPLACE'; readonly bindingVersion: number; readonly promptId: string; readonly replayed: boolean }
    | { readonly kind: 'MAX_LOCAL_ONLY'; readonly promptId: string; readonly replayed: boolean };

  const client = await pool.connect();
  let outcome: Tx1Outcome;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    outcome = await withStableConnectionLocks(
      client,
      [input.context.connectionId],
      async (lockedConnectionIds) => {
        assertConnectionLocksCover(lockedConnectionIds, [input.context.connectionId]);
        const actor = await lockPromptActorContext(client, ports.gate, input.context);
        if (!UUID_RE.test(input.promptId)) {
          return deny('NOT_FOUND');
        }

        const { rows: [lockedPrompt] } = await client.query<PromptRow>(
          `SELECT id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id, state, proof_id
             FROM foundation.endpoint_number_prompts
            WHERE id = $1::uuid AND endpoint_id = $2::uuid
            FOR UPDATE`,
          [input.promptId, actor.endpointId],
        );
        if (!lockedPrompt) {
          return deny('NOT_FOUND');
        }

        if (input.idempotencyKey !== undefined && input.idempotencyKey.length > 0 && lockedPrompt.state !== 'CONFIRMED') {
          const scope = channelActorScope(input.context.connectionId, input.context.subject);
          const { keyDigest } = journalKey(ports.ring, 'REPLACE_NUMBER', scope, input.idempotencyKey);
          const stored = await findCommandResult(client, 'REPLACE_NUMBER', scope, keyDigest);
          if (stored) {
            const { rows: [change] } = await client.query<{
              old_number_id: string | null;
              old_binding_version: number;
            }>(
              `SELECT change.old_number_id, old_b.binding_version AS old_binding_version
                 FROM foundation.identity_number_changes change
                 JOIN foundation.endpoint_bindings old_b ON old_b.id = change.old_binding_id
                WHERE change.id = $1::uuid
                  AND change.endpoint_id = $2::uuid
                  AND change.identity_id = $3::uuid`,
              [stored.resultId, actor.endpointId, actor.identityId],
            );
            if (input.invalidBody || !input.proof || !change || change.old_number_id !== lockedPrompt.number_period_id) {
              return deny('IDEMPOTENCY_KEY_REUSED');
            }
            return {
              kind: 'REPLACE',
              bindingVersion: change.old_binding_version,
              promptId: lockedPrompt.id,
              replayed: true,
            } as const;
          }
        }

        await lazilyExpireStalePrompts(client, actor.endpointId, actor.identityId);

        const { rows: [prompt] } = await client.query<PromptRow>(
          `SELECT id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id, state, proof_id
             FROM foundation.endpoint_number_prompts
            WHERE id = $1::uuid AND endpoint_id = $2::uuid`,
          [input.promptId, actor.endpointId],
        );
        if (!prompt) {
          return deny('NOT_FOUND');
        }
        if (prompt.state === 'STALE') {
          return { kind: 'STALE_CONFLICT' } as const;
        }
        if (prompt.state === 'CONFIRMED') {
          if (input.invalidBody || !input.proof) {
            return deny('CONFLICT');
          }
          const proof = input.proof;
          requireProof(ports.ring, input.context, proof);
          const { rows: [existingProof] } = await client.query<{
            connection_id: string;
            endpoint_id: string;
            payload_sha256: string;
          }>(
            `SELECT connection_id, endpoint_id, payload_sha256
               FROM foundation.channel_proofs
              WHERE id = $1::uuid`,
            [prompt.proof_id],
          );
          if (
            existingProof &&
            existingProof.connection_id === input.context.connectionId &&
            existingProof.endpoint_id === actor.endpointId &&
            existingProof.payload_sha256 === proof.payloadSha256
          ) {
            return {
              kind: 'CONFIRMED',
              result: { promptId: prompt.id, state: 'CONFIRMED', replayed: true },
            } as const;
          }
          return deny('CONFLICT');
        }
        if (input.semanticBody) {
          return deny('UNPROCESSABLE');
        }
        if (input.invalidBody || !input.proof) {
          return deny('INVALID_REQUEST');
        }

        const proof = input.proof;
        const resolved = requireProof(ports.ring, input.context, proof);

        const proofRow = await recordProof(client, {
          id: randomUUID(),
          connectionId: input.context.connectionId,
          endpointId: actor.endpointId,
          method: proof.method,
          senderLinkKind: proof.senderLink.kind,
          number: resolved,
          payloadSha256: proof.payloadSha256,
          issuedAt: proof.issuedAt,
          receivedAt: proof.admission.receivedAt,
          validUntil: proof.admission.validUntil,
        });

        const { rows: [period] } = await client.query<{
          number_digest: Buffer;
          digest_key_id: string;
          valid_from: string;
        }>(
          `SELECT number_digest, digest_key_id, valid_from
             FROM foundation.phone_identity_numbers
            WHERE id = $1::uuid AND identity_id = $2::uuid AND valid_to IS NULL`,
          [prompt.number_period_id, actor.identityId],
        );
        if (!period) {
          return deny('CONFLICT');
        }

        if (period.digest_key_id === resolved.keyId && resolved.digest.equals(period.number_digest)) {
          const { rows: [proofTime] } = await client.query<{ after_period: boolean }>(
            `SELECT received_at >= $2::timestamptz AS after_period
               FROM foundation.channel_proofs
              WHERE id = $1::uuid`,
            [proofRow.id, period.valid_from],
          );
          if (!proofTime?.after_period) {
            return deny('CHANNEL_PROOF_STALE');
          }

          const { rows: existingProofUse } = await client.query(
            `SELECT 1
               FROM foundation.endpoint_number_prompts
              WHERE proof_id = $1::uuid AND id <> $2::uuid
              LIMIT 1`,
            [proofRow.id, prompt.id],
          );
          if (existingProofUse.length > 0) {
            return deny('CONFLICT');
          }

          const auditId = await recordAuditInTx(client, 'P07_NUMBER_PROMPT_CONFIRMED', randomUUID(), {
            promptId: prompt.id,
            endpointId: actor.endpointId,
            identityId: actor.identityId,
            proofId: proofRow.id,
          });
          await client.query(
            `UPDATE foundation.endpoint_number_prompts
                SET state = 'CONFIRMED',
                    proof_id = $2::uuid,
                    audit_id = $3::uuid
              WHERE id = $1::uuid`,
            [prompt.id, proofRow.id, auditId],
          );
          return {
            kind: 'CONFIRMED',
            result: { promptId: prompt.id, state: 'CONFIRMED', replayed: false },
          } as const;
        }

        if (prompt.state === 'OPEN') {
          const auditId = await recordAuditInTx(client, 'P07_NUMBER_PROMPT_DISMISSED', randomUUID(), {
            promptId: prompt.id,
            endpointId: actor.endpointId,
            identityId: actor.identityId,
            reason: 'DIFFERENT_NUMBER',
          });
          await client.query(
            `UPDATE foundation.endpoint_number_prompts
                SET state = 'DISMISSED',
                    audit_id = $2::uuid
              WHERE id = $1::uuid`,
            [prompt.id, auditId],
          );
          /*
           * §4.3 (`MAX-02`, `MAX-P1-2`): on MAX a different (old) number is NOT a Г3
           * replacement. The prompt is dismissed with the `DIFFERENT_NUMBER` audit and
           * Step B is never started — `replaceNumber` refuses MAX anyway, so calling it
           * would only turn a calm hint into a `409`.
           */
          if (input.context.provider === 'MAX') {
            return { kind: 'MAX_LOCAL_ONLY', promptId: prompt.id, replayed: false } as const;
          }
        }
        if (input.context.provider === 'MAX') {
          // A retry after the dismissal: the same calm, non-replacing answer.
          return { kind: 'MAX_LOCAL_ONLY', promptId: prompt.id, replayed: true } as const;
        }

        return {
          kind: 'REPLACE',
          bindingVersion: actor.bindingVersion,
          promptId: prompt.id,
          replayed: false,
        } as const;
      },
      { savepointName: 'p07_confirm_num_prompt' },
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  if (outcome.kind === 'STALE_CONFLICT') {
    return deny('CONFLICT');
  }
  if (outcome.kind === 'CONFIRMED') {
    return outcome.result;
  }
  if (outcome.kind === 'MAX_LOCAL_ONLY') {
    return {
      promptId: outcome.promptId,
      state: 'DISMISSED',
      replaced: false,
      replayed: outcome.replayed,
      maxNewProfileHint: true,
    };
  }
  if (!input.proof) {
    return deny('INVALID_REQUEST');
  }

  // Step B (Tx 2): separate transaction via replaceNumberWithPool so revocation fences & §4.6 lock order are preserved.
  const replacePorts: ContinuationApiPorts = {
    ring: ports.ring,
    keySlots: ports.keySlots,
    activityPolicy: ports.activityPolicy ?? channelActivityPolicy,
    revocationGate: ports.gate,
    staffCapability: { permits: () => Promise.resolve(false) },
    ...(ports.ownership !== undefined ? { ownership: ports.ownership } : {}),
    ...(ports.revocationJournal !== undefined ? { revocationJournal: ports.revocationJournal } : {}),
    ...(ports.onRevocationPrepared !== undefined ? { onRevocationPrepared: ports.onRevocationPrepared } : {}),
  };

  const replaced = await replaceNumberWithPool(
    pool,
    replacePorts,
    actorOf(input.context),
    {
      expectedBindingVersion: outcome.bindingVersion,
      newClaim: { context: input.context, proof: input.proof },
      key: input.idempotencyKey ?? randomUUID(),
    },
  );
  return {
    promptId: outcome.promptId,
    state: 'DISMISSED',
    replaced: true,
    replayed: outcome.replayed,
    bindingVersion: replaced.bindingVersion,
    changedAt: replaced.changedAt,
  };
}

/**
 * Dismisses an `OPEN` D80 prompt (`OPEN -> DISMISSED`), or returns `{ promptId, state: 'DISMISSED' }`
 * idempotently if already `DISMISSED` (§3.6).
 */
export async function dismissNumberPrompt(
  pool: Pick<Pool, 'connect'>,
  ports: { readonly gate: RevocationRuntimeGate },
  input: { readonly context: P07ChannelContext; readonly promptId: string },
): Promise<DismissNumberPromptResult> {
  type DismissTxOutcome =
    | { readonly kind: 'STALE_CONFLICT' }
    | { readonly kind: 'DONE'; readonly result: DismissNumberPromptResult };

  const client = await pool.connect();
  let outcome: DismissTxOutcome;

  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL synchronous_commit = on');
    await ports.gate.assertRuntimeReady(client);

    outcome = await withStableConnectionLocks(
      client,
      [input.context.connectionId],
      async (lockedConnectionIds): Promise<DismissTxOutcome> => {
        assertConnectionLocksCover(lockedConnectionIds, [input.context.connectionId]);
        const actor = await lockPromptActorContext(client, ports.gate, input.context);
        if (!UUID_RE.test(input.promptId)) {
          return deny('NOT_FOUND');
        }
        await lazilyExpireStalePrompts(client, actor.endpointId, actor.identityId);

        const { rows: [prompt] } = await client.query<PromptRow>(
          `SELECT id, endpoint_id, binding_id, identity_id, number_change_id, number_period_id, state, proof_id
             FROM foundation.endpoint_number_prompts
            WHERE id = $1::uuid AND endpoint_id = $2::uuid
            FOR UPDATE`,
          [input.promptId, actor.endpointId],
        );
        if (!prompt) {
          return deny('NOT_FOUND');
        }
        if (prompt.state === 'STALE') {
          return { kind: 'STALE_CONFLICT' };
        }
        if (prompt.state === 'CONFIRMED') {
          return deny('CONFLICT');
        }
        if (prompt.state === 'DISMISSED') {
          return { kind: 'DONE', result: { promptId: prompt.id, state: 'DISMISSED' } };
        }

        const auditId = await recordAuditInTx(client, 'P07_NUMBER_PROMPT_DISMISSED', randomUUID(), {
          promptId: prompt.id,
          endpointId: actor.endpointId,
          identityId: actor.identityId,
        });
        await client.query(
          `UPDATE foundation.endpoint_number_prompts
              SET state = 'DISMISSED',
                  audit_id = $2::uuid
            WHERE id = $1::uuid`,
          [prompt.id, auditId],
        );
        return { kind: 'DONE', result: { promptId: prompt.id, state: 'DISMISSED' } };
      },
      { savepointName: 'p07_dismiss_num_prompt' },
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  if (outcome.kind === 'STALE_CONFLICT') {
    return deny('CONFLICT');
  }
  return outcome.result;
}
