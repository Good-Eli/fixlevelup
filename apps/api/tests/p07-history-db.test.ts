/**
 * P07-01b · the channel history read, proven against a real P07 database
 * (docs/P07-01-CONTRACT.md §6; §10 table row for `p07-history-db`).
 *
 * The page is driven through `history/store.ts` under the RUNTIME role. Three claims
 * matter and each is measured rather than asserted from the code:
 *
 *   1. **Own history only.** Another account's request is invisible; at
 *      `LOCAL_ONLY` even the same identity's rows from another account are invisible.
 *   2. **The projection is closed.** A page carries a public number and a client
 *      status — no request id, no internal status name, no phone.
 *   3. **The cursor cannot leave its scope.** A cursor minted for one binding or one
 *      mode is refused when replayed under another, instead of returning a mixed page.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { ConnectionRow, P07Fixture } from './p07-fixture.js';
import {
  readChannelPage, readCursor, readLimit, writeCursor, P07_HISTORY_MAX_LIMIT,
} from '../src/requests/history/store.js';
import { clientStatusOf } from '../src/requests/history/status.js';
import { RequestFailure } from '../src/requests/intake/errors.js';

interface Account { readonly endpointId: string; readonly bindingId: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function refusalOf(run: () => unknown): Promise<string> {
  try { await run(); return 'NONE'; }
  catch (error) { return error instanceof RequestFailure ? error.code : 'OTHER'; }
}

p07DatabaseIntegration('P07 channel history read', () => {
  let fixture: P07Fixture;
  let connection: ConnectionRow;

  beforeAll(async () => {
    fixture = await startP07Database();
    const { createConnection } = await import('./p07-fixture.js');
    connection = await createConnection(fixture.migrator, { provider: 'TG', environment: 'SYNTHETIC' });
  });
  afterAll(async () => { await fixture.close(); });

  /**
   * One request with a channel origin.
   *
   * The request itself comes from the fixture's complete aggregate (request + event +
   * audit + outbox + receipt), because the schema refuses a request row without a
   * durable command for its version. The command is `ChangeDetails`, not
   * `CreateRepair`: the read path under test never inspects the command, and a
   * `CreateRepair` event would drag in the whole intake evidence chain that
   * `p07-effect-guard-db` already proves. What the read path DOES depend on is the
   * origin chain, so every referenced row here is real: the proof and the channel
   * consent belong to the same endpoint as the origin.
   */
  async function channelRequest(input: {
    readonly identityId: string; readonly endpointId: string; readonly bindingId: string;
  }): Promise<{ requestId: string; publicNumber: string }> {
    const { createRequestWithEvent } = await import('./p07-fixture.js');
    // `created_at` is immutable by trigger, so ordering is exercised through the
    // natural clock: each aggregate is created after the previous one.
    const requestId = await createRequestWithEvent(fixture);
    await fixture.basis(async (client) => {
      const proofId = randomUUID();
      await client.query(`INSERT INTO foundation.channel_proofs
          (id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,issued_at,received_at,
            valid_until,state)
        VALUES ($1,$2,$3,'TG_CONTACT_REQUEST',$4,$5,'TG_USER_ID_MATCH',clock_timestamp()-interval '60 seconds',
          clock_timestamp()-interval '30 seconds',clock_timestamp()+interval '10 minutes','FRESH')`,
      [proofId, connection.id, input.endpointId, randomBytes(32), randomBytes(32).toString('hex')]);
      // One ACTIVE GIVEN per endpoint is a schema invariant, so a second request of the
      // same account reuses the consent it already gave.
      const existing = await client.query<{ id: string }>(`SELECT id FROM foundation.consent_records
        WHERE channel_endpoint_id=$1 AND source='CHANNEL' AND action='GIVEN'
          AND purpose='REQUEST_PROCESSING'`, [input.endpointId]);
      let consentId = existing.rows[0]?.id;
      if (consentId === undefined) {
        consentId = randomUUID();
        await client.query(`INSERT INTO foundation.consent_records
            (id,session_id,channel_endpoint_id,document_id,document_version_id,purpose,action,legal_basis,source,
              evidence_ref)
          SELECT $1,NULL,$2,v.document_id,v.id,'REQUEST_PROCESSING','GIVEN',v.legal_basis,'CHANNEL',$3
          FROM foundation.legal_document_versions v WHERE v.id=$4 AND v.purpose='REQUEST_PROCESSING'`,
        [consentId, input.endpointId, randomUUID(), fixture.consentDocumentVersionId]);
      }
      await client.query(`INSERT INTO foundation.request_channel_origins
        (request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [requestId, connection.provider, connection.id, input.endpointId, input.identityId, proofId,
        consentId, input.bindingId]);
    });
    const { rows: [row] } = await fixture.migrator.query<{ public_number: string }>(
      'SELECT public_number::text FROM foundation.requests WHERE id=$1', [requestId]);
    return { requestId, publicNumber: row?.public_number ?? '' };
  }

  /** An identity with two platform accounts, each with its own ACTIVE binding. */
  async function identityWithAccounts(modes: { readonly first: string; readonly second: string }): Promise<{
    readonly identityId: string;
    readonly accounts: readonly [Account, Account];
  }> {
    const identityId = randomUUID();
    await fixture.basis(async (client) => {
      await client.query('INSERT INTO foundation.phone_identities(id) VALUES ($1)', [identityId]);
    });
    const create = async (mode: string): Promise<Account> => {
      const endpointId = randomUUID();
      const bindingId = randomUUID();
      await fixture.basis(async (client) => {
        await client.query(`INSERT INTO foundation.channel_endpoints(id,connection_id,subject,state)
          VALUES ($1,$2,$3,'ACTIVE')`, [endpointId, connection.id, `tg-${randomUUID()}`]);
        const basis = mode === 'ALLOWED' ? 'PLATFORM_UNRESTRICTED' : null;
        await client.query(`INSERT INTO foundation.endpoint_bindings
            (id,endpoint_id,identity_id,binding_version,state,cross_channel_mode,cross_channel_basis)
          VALUES ($1,$2,$3,1,'ACTIVE',$4,$5)`, [bindingId, endpointId, identityId, mode, basis]);
      });
      return { endpointId, bindingId };
    };
    return { identityId, accounts: [await create(modes.first), await create(modes.second)] };
  }

  it('returns only the account\'s own requests at LOCAL_ONLY', async () => {
    const { identityId, accounts } = await identityWithAccounts({ first: 'LOCAL_ONLY', second: 'LOCAL_ONLY' });
    const mine = await channelRequest({ identityId, endpointId: accounts[0].endpointId, bindingId: accounts[0].bindingId });
    const other = await channelRequest({ identityId, endpointId: accounts[1].endpointId, bindingId: accounts[1].bindingId });
    const page = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'LOCAL_ONLY', bindingId: accounts[0].bindingId,
      position: null, limit: 20 }));
    // The same person's OTHER account is not this account's history.
    expect(page.items.map((item) => item.publicNumber)).toEqual([mine.publicNumber]);
    expect(page.items.map((item) => item.publicNumber)).not.toContain(other.publicNumber);
    expect(page.nextCursor).toBeNull();
  });

  it('returns the whole identity history at ALLOWED', async () => {
    const { identityId, accounts } = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    const first = await channelRequest({ identityId, endpointId: accounts[0].endpointId, bindingId: accounts[0].bindingId });
    const second = await channelRequest({ identityId, endpointId: accounts[1].endpointId, bindingId: accounts[1].bindingId });
    const page = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'ALLOWED', bindingId: accounts[0].bindingId,
      position: null, limit: 20 }));
    const numbers = page.items.map((item) => item.publicNumber);
    expect(numbers).toContain(first.publicNumber);
    expect(numbers).toContain(second.publicNumber);
  });

  it('never exposes another identity\'s request', async () => {
    const left = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    const right = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    await channelRequest({ identityId: right.identityId, endpointId: right.accounts[0].endpointId, bindingId: right.accounts[0].bindingId });
    const page = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId: left.identityId, endpointId: left.accounts[0].endpointId, mode: 'ALLOWED',
      bindingId: left.accounts[0].bindingId, position: null, limit: 20 }));
    expect(page.items).toHaveLength(0);
  });

  it('projects a public number and a client status, and nothing else', async () => {
    const { identityId, accounts } = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    // An internal status the client vocabulary does not contain still projects.
    await channelRequest({ identityId, endpointId: accounts[0].endpointId, bindingId: accounts[0].bindingId });
    const page = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'ALLOWED', bindingId: accounts[0].bindingId,
      position: null, limit: 20 }));
    const item = page.items[0];
    expect(item).toBeDefined();
    // Exactly two keys: no request id, no internal status, no phone, no city.
    expect(Object.keys(item ?? {}).sort()).toEqual(['clientStatus', 'publicNumber']);
    // A NEW request projects as ACCEPTED; the full internal-status vocabulary is
    // covered by p07-client-status-unit against ALL_STATUSES.
    expect(item?.clientStatus).toBe('ACCEPTED');
    expect(item?.publicNumber).toMatch(/^[0-9]+$/);
  });

  it('orders newest first and pages with a stable cursor', async () => {
    const { identityId, accounts } = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    const created: { requestId: string; publicNumber: string }[] = [];
    // `created_at` is immutable, so the order comes from the real clock: each
    // aggregate is created after the previous one.
    for (let index = 0; index < 5; index += 1) {
      created.push(await channelRequest({ identityId, endpointId: accounts[0].endpointId,
        bindingId: accounts[0].bindingId }));
    }
    const first = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'ALLOWED', bindingId: accounts[0].bindingId,
      position: null, limit: 2 }));
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    // Newest first: the last two created come back first.
    expect(first.items.map((item) => item.publicNumber))
      .toEqual([created.at(4)?.publicNumber, created.at(3)?.publicNumber]);
    // The cursor resumes strictly after the last returned row, without repeating it.
    const scope = { identityId, bindingId: accounts[0].bindingId, mode: 'ALLOWED', limit: 2 };
    const position = readCursor(first.nextCursor, scope);
    const second = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'ALLOWED', bindingId: accounts[0].bindingId,
      position, limit: 2 }));
    expect(second.items.map((item) => item.publicNumber))
      .toEqual([created.at(2)?.publicNumber, created.at(1)?.publicNumber]);
    const lastPosition = readCursor(second.nextCursor, scope);
    const third = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'ALLOWED', bindingId: accounts[0].bindingId,
      position: lastPosition, limit: 2 }));
    expect(third.items.map((item) => item.publicNumber)).toEqual([created.at(0)?.publicNumber]);
    // The final page announces the end rather than handing out a dead cursor.
    expect(third.nextCursor).toBeNull();
  });

  it('refuses a cursor minted for another binding or another mode', async () => {
    const { identityId, accounts } = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    await channelRequest({ identityId, endpointId: accounts[0].endpointId, bindingId: accounts[0].bindingId });
    await channelRequest({ identityId, endpointId: accounts[0].endpointId, bindingId: accounts[0].bindingId });
    const scope = { identityId, bindingId: accounts[0].bindingId, mode: 'ALLOWED', limit: 1 };
    const page = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'ALLOWED', bindingId: accounts[0].bindingId,
      position: null, limit: 1 }));
    const cursor = page.nextCursor ?? '';
    // Same cursor, different binding: the page would mix two volumes.
    expect(await refusalOf(() => readCursor(cursor,
      { ...scope, bindingId: accounts[1].bindingId }))).toBe('INVALID_REQUEST');
    // Same cursor, different mode: the visible set changed under it.
    expect(await refusalOf(() => readCursor(cursor, { ...scope, mode: 'LOCAL_ONLY' })))
      .toBe('INVALID_REQUEST');
    // Same cursor, different page size: the boundary is not the same boundary.
    expect(await refusalOf(() => readCursor(cursor, { ...scope, limit: 5 })))
      .toBe('INVALID_REQUEST');
    // The scope it was minted for still accepts it.
    expect(readCursor(cursor, scope)).not.toBeNull();
  });

  it('refuses a malformed or forged cursor instead of guessing', async () => {
    const { identityId, accounts } = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    const scope = { identityId, bindingId: accounts[0].bindingId, mode: 'ALLOWED', limit: 20 };
    for (const bad of ['', 'a~b', 'a~b~c', 'not-an-instant~1~deadbeef',
      '2026-01-01T00:00:00.000000Z~1~deadbeef', '2026-01-01T00:00:00.000000Z~notanumber~deadbeef']) {
      expect(await refusalOf(() => readCursor(bad, scope))).toBe('INVALID_REQUEST');
    }
    // A 20-digit number would overflow the SQL bigint cast (22003) and surface as\n    // NOT_READY; it is refused as malformed instead.\n    const overflow = writeCursor({ createdAt: '2026-01-01T00:00:00.000000Z', publicNumber: '9'.repeat(20) }, scope);\n    expect(await refusalOf(() => readCursor(overflow, scope))).toBe('INVALID_REQUEST');\n    // A well-shaped cursor with the wrong digest is refused, never widened.
    const forged = [writeCursor({ createdAt: '2026-01-01T00:00:00.000000Z', publicNumber: '1' }, scope).split('~')[0],
      '1', 'f'.repeat(32)].join('~');
    expect(await refusalOf(() => readCursor(forged, scope))).toBe('INVALID_REQUEST');
    expect(readCursor(null, scope)).toBeNull();
  });

  it('clamps the page size and refuses a non-positive one', async () => {
    expect(readLimit(1)).toBe(1);
    expect(readLimit(P07_HISTORY_MAX_LIMIT + 100)).toBe(P07_HISTORY_MAX_LIMIT);
    expect(await refusalOf(() => readLimit(0))).toBe('INVALID_REQUEST');
    expect(await refusalOf(() => readLimit(-1))).toBe('INVALID_REQUEST');
    expect(await refusalOf(() => readLimit(1.5))).toBe('INVALID_REQUEST');
  });

  it('reports an unknown internal status as UNKNOWN rather than leaking it', () => {
    expect(clientStatusOf('WAITING_PARTS')).toBe('IN_PROGRESS');
    expect(clientStatusOf('NEW')).toBe('ACCEPTED');
    expect(clientStatusOf('CLOSED')).toBe('CLOSED');
    // A status this build does not know is UNKNOWN, not the raw value.
    expect(clientStatusOf('SOME_FUTURE_STATUS')).toBe('UNKNOWN');
    expect(clientStatusOf('__proto__')).toBe('UNKNOWN');
    expect(clientStatusOf('constructor')).toBe('UNKNOWN');
  });

  it('refuses a history read for an account with no endpoint or no binding', async () => {
    // No endpoint at all: the account never wrote, so there is nothing to read.
    const { findChannelEndpoint, lockReadingBinding } = await import('../src/requests/intake/channel.js');
    const missing = await fixture.asRuntime(async (client) =>
      findChannelEndpoint(client, { connectionId: connection.id, subject: `tg-${randomUUID()}` }));
    expect(missing).toBeUndefined();
    // An endpoint whose binding was revoked is a 404 internally (D9).
    const { accounts } = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    await fixture.basis(async (client) => {
      await client.query(`UPDATE foundation.endpoint_bindings SET state='REVOKED',revoked_at=clock_timestamp(),
        revoke_reason='CUSTOMER' WHERE id=$1`, [accounts[0].bindingId]);
    });
    expect(await refusalOf(() => fixture.asRuntime(async (client) =>
      lockReadingBinding(client, accounts[0].endpointId)))).toBe('BINDING_REVOKED');
  });

  it('binds the visibility predicate to the mode, not to the caller\'s claim', async () => {
    // The mode comes from the binding row, so a caller cannot widen visibility by
    // asking for ALLOWED on a LOCAL_ONLY binding.
    const { identityId, accounts } = await identityWithAccounts({ first: 'LOCAL_ONLY', second: 'ALLOWED' });
    const mine = await channelRequest({ identityId, endpointId: accounts[0].endpointId, bindingId: accounts[0].bindingId });
    const other = await channelRequest({ identityId, endpointId: accounts[1].endpointId, bindingId: accounts[1].bindingId });
    const { lockReadingBinding } = await import('../src/requests/intake/channel.js');
    const page = await fixture.asRuntime(async (client) => {
      const binding = await lockReadingBinding(client, accounts[0].endpointId);
      // The stored mode wins; there is no parameter that could override it.
      expect(binding.mode).toBe('LOCAL_ONLY');
      return await readChannelPage(client, { identityId, endpointId: accounts[0].endpointId, mode: binding.mode,
        bindingId: binding.id, position: null, limit: 20 });
    });
    expect(page.items.map((item) => item.publicNumber)).toEqual([mine.publicNumber]);
    expect(page.items.map((item) => item.publicNumber)).not.toContain(other.publicNumber);
  });

  it('does not expose a request whose origin names another endpoint at LOCAL_ONLY', async () => {
    // A row created by the other account, read by this one under LOCAL_ONLY: absent
    // even though the identity matches, because visibility follows the endpoint.
    const { identityId, accounts } = await identityWithAccounts({ first: 'LOCAL_ONLY', second: 'ALLOWED' });
    await channelRequest({ identityId, endpointId: accounts[1].endpointId, bindingId: accounts[1].bindingId });
    const page = await fixture.asRuntime(async (client: PoolClient) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'LOCAL_ONLY', bindingId: accounts[0].bindingId,
      position: null, limit: 20 }));
    expect(page.items).toHaveLength(0);
    // The public number of an invisible row is never echoed back.
    const { rows } = await fixture.migrator.query<{ public_number: string }>(
      `SELECT r.public_number::text FROM foundation.requests r JOIN foundation.request_channel_origins o
        ON o.request_id=r.id WHERE o.identity_id=$1`, [identityId]);
    expect(rows.length).toBeGreaterThan(0);
    expect(page.items.map((item) => item.publicNumber)).not.toContain(rows[0]?.public_number);
  });

  it('keeps the cursor opaque: it carries no identity or endpoint id', async () => {
    const { identityId, accounts } = await identityWithAccounts({ first: 'ALLOWED', second: 'ALLOWED' });
    await channelRequest({ identityId, endpointId: accounts[0].endpointId, bindingId: accounts[0].bindingId });
    await channelRequest({ identityId, endpointId: accounts[0].endpointId, bindingId: accounts[0].bindingId });
    const page = await fixture.asRuntime(async (client) => readChannelPage(client, {
      identityId, endpointId: accounts[0].endpointId, mode: 'ALLOWED', bindingId: accounts[0].bindingId,
      position: null, limit: 1 }));
    const cursor = page.nextCursor ?? '';
    // A digest, not the identifiers: a client cannot read the scope out of it.
    expect(cursor).not.toContain(identityId);
    expect(cursor).not.toContain(accounts[0].endpointId);
    expect(cursor).not.toContain(accounts[0].bindingId);
    expect(cursor.split('~')).toHaveLength(3);
    // It is not a UUID-shaped value either, so it cannot be mistaken for an id.
    expect(UUID.test(cursor)).toBe(false);
  });
});
