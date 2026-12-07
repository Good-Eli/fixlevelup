import { createHash, randomInt, randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { AUTHORIZATION_SERVICE } from '../authz/authorization.resources.js';
import type { AuthorizationServiceApi, SessionProof } from '../authz/authorization.service.js';
import { ALERT_CHANNEL_BINDING_PORT } from './ports.js';
import type { AlertChannelBindingPort, StaffAlertProvider } from './ports.js';
import { consumeStaffNotificationThrottle } from './throttle.js';

const ALERT_LINK_TOKEN_WINDOW_SECONDS = 900;
const ALERT_LINK_TOKEN_LIMIT = 5;
const LINK_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LINK_CODE_RE = /^FLS-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const PROVIDERS: readonly StaffAlertProvider[] = Object.freeze(['MAX', 'VK']);

export interface StaffAlertChannelStatusDto {
  readonly provider: StaffAlertProvider;
  readonly available: boolean;
  readonly linked: boolean;
  readonly enabled: boolean;
  readonly linkedAt: string | null;
  readonly maskedSubject: string | null;
}

export interface StaffAlertLinkTokenDto {
  readonly code: string;
  readonly expiresAt: string;
  readonly botDeepLink: string | null;
}

interface AlertLinkRow {
  readonly provider: StaffAlertProvider;
  readonly enabled: boolean;
  readonly linked_at: Date;
  readonly external_subject: string;
}

function generateLinkCode(): string {
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i += 1) {
    part1 += LINK_CODE_ALPHABET[randomInt(0, LINK_CODE_ALPHABET.length)] ?? 'A';
    part2 += LINK_CODE_ALPHABET[randomInt(0, LINK_CODE_ALPHABET.length)] ?? 'A';
  }
  return `FLS-${part1}-${part2}`;
}

export function maskAlertExternalSubject(subject: string): string {
  const trimmed = subject.trim();
  if (trimmed.length <= 4) {
    return '****';
  }
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
}

function toStatusDto(
  provider: StaffAlertProvider,
  row: AlertLinkRow | undefined,
  bindingPort?: AlertChannelBindingPort,
): StaffAlertChannelStatusDto {
  return {
    provider,
    available: bindingPort?.isProviderAvailable(provider) ?? false,
    linked: row !== undefined,
    enabled: row ? row.enabled : false,
    linkedAt: row ? row.linked_at.toISOString() : null,
    maskedSubject: row ? maskAlertExternalSubject(row.external_subject) : null,
  };
}

export type ConsumeStaffAlertLinkResult =
  | { readonly ok: true; readonly linkId: string; readonly staffId: string }
  | {
      readonly ok: false;
      readonly reason: 'INVALID_FORMAT' | 'NOT_FOUND_OR_USED' | 'EXPIRED' | 'STAFF_INACTIVE' | 'CONNECTION_INACTIVE';
    };

/**
 * Atomically consumes a one-time `FLS-XXXX-XXXX` token for an `ACTIVE` staff member and binds
 * their personal MAX/VK account in `foundation.staff_channel_alert_links`.
 *
 * Never creates or touches client `phone_identities`, `endpoint_bindings`, or `web_sessions`.
 */
export async function consumeStaffAlertLinkCode(
  client: PoolClient,
  params: {
    readonly provider: StaffAlertProvider;
    readonly connectionId: string;
    readonly externalSubject: string;
    readonly code: string;
  },
): Promise<ConsumeStaffAlertLinkResult> {
  const normalizedCode = params.code.trim().toUpperCase();
  if (!LINK_CODE_RE.test(normalizedCode)) {
    return { ok: false, reason: 'INVALID_FORMAT' };
  }
  const codeHash = createHash('sha256').update(normalizedCode, 'utf8').digest('hex');

  const { rows: [tokenRow] } = await client.query<{
    id: string;
    staff_id: string;
    state: string;
    expired: boolean;
    employment_state: string;
  }>(
    `SELECT t.id,
            t.staff_id,
            t.state,
            (t.expires_at <= clock_timestamp()) AS expired,
            s.employment_state
       FROM foundation.staff_channel_alert_link_tokens t
       JOIN foundation.staff s ON s.id = t.staff_id
      WHERE t.code_hash = $1::char(64)
        AND t.provider = $2::varchar
      FOR UPDATE OF t`,
    [codeHash, params.provider],
  );

  if (!tokenRow || tokenRow.state !== 'ISSUED') {
    return { ok: false, reason: 'NOT_FOUND_OR_USED' };
  }
  if (tokenRow.expired) {
    await client.query(
      `UPDATE foundation.staff_channel_alert_link_tokens
          SET state = 'EXPIRED'
        WHERE id = $1::uuid AND state = 'ISSUED'`,
      [tokenRow.id],
    );
    return { ok: false, reason: 'EXPIRED' };
  }
  if (tokenRow.employment_state !== 'ACTIVE') {
    return { ok: false, reason: 'STAFF_INACTIVE' };
  }

  const { rowCount: connCount } = await client.query(
    `SELECT 1
       FROM foundation.channel_connections
      WHERE id = $1::uuid
        AND provider = $2::varchar
        AND state = 'ACTIVE'`,
    [params.connectionId, params.provider],
  );
  if (connCount !== 1) {
    return { ok: false, reason: 'CONNECTION_INACTIVE' };
  }

  await client.query(
    `UPDATE foundation.staff_channel_alert_link_tokens
        SET state = 'CONSUMED',
            consumed_at = clock_timestamp()
      WHERE id = $1::uuid AND state = 'ISSUED'`,
    [tokenRow.id],
  );

  await client.query(
    `UPDATE foundation.staff_channel_alert_links
        SET state = 'REVOKED',
            revoked_at = clock_timestamp()
      WHERE state = 'ACTIVE'
        AND (
          (staff_id = $1::uuid AND provider = $2::varchar)
          OR (connection_id = $3::uuid AND external_subject = $4::varchar)
        )`,
    [tokenRow.staff_id, params.provider, params.connectionId, params.externalSubject],
  );

  const linkId = randomUUID();
  await client.query(
    `INSERT INTO foundation.staff_channel_alert_links
       (id, staff_id, provider, connection_id, external_subject, enabled, state, linked_at)
     VALUES ($1::uuid, $2::uuid, $3::varchar, $4::uuid, $5::varchar, true, 'ACTIVE', clock_timestamp())`,
    [linkId, tokenRow.staff_id, params.provider, params.connectionId, params.externalSubject],
  );

  return { ok: true, linkId, staffId: tokenRow.staff_id };
}

@Injectable()
export class StaffAlertChannelsService {
  constructor(
    @Inject(AUTHORIZATION_SERVICE) private readonly auth: AuthorizationServiceApi,
    @Optional() @Inject(ALERT_CHANNEL_BINDING_PORT) private readonly bindingPort?: AlertChannelBindingPort | undefined,
  ) {}

  list(proof: SessionProof, ownerId: string): Promise<readonly StaffAlertChannelStatusDto[]> {
    return this.auth.authorizeForRead(proof, 'staff.self.alertchannels.manage', { kind: 'SELF', ownerId }, async (ctx) => {
      const { rows } = await ctx.client.query<AlertLinkRow>(
        `SELECT provider, enabled, linked_at, external_subject
           FROM foundation.staff_channel_alert_links
          WHERE staff_id = $1::uuid
            AND state = 'ACTIVE'`,
        [ctx.staffId],
      );
      const byProvider = new Map<StaffAlertProvider, AlertLinkRow>();
      for (const row of rows) {
        byProvider.set(row.provider, row);
      }
      return PROVIDERS.map((provider) => toStatusDto(provider, byProvider.get(provider), this.bindingPort));
    });
  }

  issueLinkToken(proof: SessionProof, ownerId: string, provider: StaffAlertProvider): Promise<StaffAlertLinkTokenDto> {
    if (!this.bindingPort?.isProviderAvailable(provider)) {
      throw new ServiceUnavailableException();
    }
    const botDeepLink = this.bindingPort.getBotDeepLink(provider);

    return this.auth.authorizeForWrite(proof, 'staff.self.alertchannels.manage', { kind: 'SELF', ownerId }, async (ctx) => {
      await consumeStaffNotificationThrottle(ctx.client, {
        bucketType: 'ALERT_LINK_TOKEN',
        staffId: ctx.staffId,
        scopeKey: provider,
        windowSeconds: ALERT_LINK_TOKEN_WINDOW_SECONDS,
        limit: ALERT_LINK_TOKEN_LIMIT,
      });

      await ctx.client.query(
        `UPDATE foundation.staff_channel_alert_link_tokens
            SET state = 'REVOKED'
          WHERE staff_id = $1::uuid
            AND provider = $2::varchar
            AND state = 'ISSUED'`,
        [ctx.staffId, provider],
      );

      const code = generateLinkCode();
      const codeHash = createHash('sha256').update(code, 'utf8').digest('hex');
      const { rows: [inserted] } = await ctx.client.query<{ expires_at: Date }>(
        `WITH ts AS (SELECT clock_timestamp() AS now)
         INSERT INTO foundation.staff_channel_alert_link_tokens
           (id, staff_id, provider, code_hash, state, created_at, expires_at)
         SELECT $1::uuid, $2::uuid, $3::varchar, $4::char(64), 'ISSUED', ts.now, ts.now + INTERVAL '10 minutes'
           FROM ts
         RETURNING expires_at`,
        [randomUUID(), ctx.staffId, provider, codeHash],
      );
      if (!inserted) {
        throw new ServiceUnavailableException();
      }
      return {
        code,
        expiresAt: inserted.expires_at.toISOString(),
        botDeepLink,
      };
    });
  }

  setEnabled(proof: SessionProof, ownerId: string, provider: StaffAlertProvider, enabled: boolean): Promise<StaffAlertChannelStatusDto> {
    return this.auth.authorizeForWrite(proof, 'staff.self.alertchannels.manage', { kind: 'SELF', ownerId }, async (ctx) => {
      const { rows: [updated] } = await ctx.client.query<AlertLinkRow>(
        `UPDATE foundation.staff_channel_alert_links
            SET enabled = $3::boolean
          WHERE staff_id = $1::uuid
            AND provider = $2::varchar
            AND state = 'ACTIVE'
          RETURNING provider, enabled, linked_at, external_subject`,
        [ctx.staffId, provider, enabled],
      );
      if (!updated) {
        throw new NotFoundException();
      }
      return toStatusDto(provider, updated, this.bindingPort);
    });
  }

  unlink(proof: SessionProof, ownerId: string, provider: StaffAlertProvider): Promise<void> {
    return this.auth.authorizeForWrite(proof, 'staff.self.alertchannels.manage', { kind: 'SELF', ownerId }, async (ctx) => {
      const { rowCount } = await ctx.client.query(
        `UPDATE foundation.staff_channel_alert_links
            SET state = 'REVOKED',
                revoked_at = clock_timestamp()
          WHERE staff_id = $1::uuid
            AND provider = $2::varchar
            AND state = 'ACTIVE'`,
        [ctx.staffId, provider],
      );
      if (rowCount !== 1) {
        throw new NotFoundException();
      }
    });
  }
}
