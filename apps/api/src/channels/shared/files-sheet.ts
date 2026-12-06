import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  Body, Controller, Header, HttpCode, HttpException, Inject, Param, Post, Req,
  UnauthorizedException, UseFilters,
} from '@nestjs/common';
import { P05DecodeError } from '@fixlevelup/p03-contracts/p05';
import { decodeP07ChannelContext, type P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import type { Pool } from 'pg';
import { listVisibleClientFilesForCard } from '../../files/client-files/access.js';
import type { ClientFilesServicePorts } from '../../files/client-files/types.js';
import { authorizeClientRead } from '../../history/access/authorize.js';
import { ClientHistoryProblemFilter } from '../../history/http/client-routes.js';
import { sealClientHandle } from '../../requests/crypto/client-handle.js';
import { deny, RequestFailure } from '../../requests/intake/errors.js';
import { createPgUiActionStore, UI_ACTION_TOKEN_PATTERN } from './living-card-runner.js';

export const CLIENT_FILES_SHEET = Symbol('CLIENT_FILES_SHEET');

export interface ClientFilesSheetDeps extends Pick<ClientFilesServicePorts, 'audit' | 'gate' | 'ledger' | 'ring'> {
  readonly pool: Pick<Pool, 'connect'>;
  /** The platform adapter verifies init data and resolves the admitted account. */
  readonly verifyContext: (input: { provider: 'TG' | 'MAX'; connectionId: string; initData: string }) =>
    P07ChannelContext | Promise<P07ChannelContext>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function uniqueHeader(req: IncomingMessage, key: string): string | undefined {
  const values = req.headersDistinct[key];
  return values?.length === 1 ? values[0] : undefined;
}

/** Shared fifth files route. Only adapter compositions can supply the verifier. */
@Controller('api/v1/channels')
@UseFilters(ClientHistoryProblemFilter)
export class ClientFilesSheetController {
  constructor(@Inject(CLIENT_FILES_SHEET) private readonly deps: ClientFilesSheetDeps) {}

  @Post(':platform/miniapp/files/bootstrap')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async bootstrap(@Param('platform') platform: string, @Req() req: IncomingMessage, @Body() body: unknown) {
    const provider = platform === 'telegram' ? 'TG' : platform === 'max' ? 'MAX' : undefined;
    if (provider === undefined) { return deny('NOT_FOUND'); }
    if ((req.url ?? '').includes('?') || body === null || typeof body !== 'object'
      || Array.isArray(body) || Object.keys(body).length !== 1 || !('actionToken' in body)
      || typeof body.actionToken !== 'string' || !UI_ACTION_TOKEN_PATTERN.test(body.actionToken)) {
      return deny('INVALID_REQUEST');
    }
    const connectionId = uniqueHeader(req, 'x-channel-connection-id');
    const initData = uniqueHeader(req, provider === 'TG' ? 'x-telegram-init-data' : 'x-max-init-data');
    if (connectionId === undefined || !UUID.test(connectionId) || !initData || initData.length > 8192) {
      return deny('CHANNEL_ORIGIN_REQUIRED');
    }
    let rawContext: P07ChannelContext;
    try {
      rawContext = await this.deps.verifyContext({ provider, connectionId, initData });
    } catch (error) {
      if (error instanceof RequestFailure || error instanceof P05DecodeError || error instanceof HttpException) {
        throw error;
      }
      throw new UnauthorizedException();
    }
    const context = decodeP07ChannelContext(rawContext);
    if (context.provider !== provider || context.connectionId !== connectionId) {
      return deny('CHANNEL_ORIGIN_REQUIRED');
    }
    const action = await createPgUiActionStore(this.deps.pool).resolve({
      token: body.actionToken, connectionId, subject: context.subject,
    });
    if (action.outcome !== 'RESOLVED' || action.action.actionKind !== 'OPEN_FILES_SHEET'
      || !UUID.test(action.action.targetRef)) { return deny('NOT_FOUND'); }
    const head = await this.deps.ledger.currentHead().catch(() => deny('DEPENDENCY_UNAVAILABLE'));
    if (!head.attestedAfterRestore) { return deny('DEPENDENCY_UNAVAILABLE'); }

    const client = await this.deps.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      const access = await authorizeClientRead(client, this.deps.gate, {
        context, requestId: action.action.targetRef, mode: 'READ', requestLock: 'SHARE',
        lockFileRuntimeEpoch: true, requireFilesVisible: true,
      });
      const visible = await listVisibleClientFilesForCard(client, {
        requestId: access.requestId, originConsentId: access.originConsentId,
      });
      const files = visible.filter((file) => PHOTO_MIMES.has(file.mime));
      if (files.length > 0) {
        await this.deps.audit.record('P07_READ_CLIENT_FILE', randomUUID(), {
          requestId: access.requestId, readerIdentityId: access.reader.identityId,
          readerEndpointId: access.reader.endpointId, stage: 'SHEET_BOOTSTRAP',
        });
      }
      const requestHandle = sealClientHandle(this.deps.ring, access, {
        purpose: 'CARD_READ', readerIdentityId: access.reader.identityId, readerEndpointId: access.reader.endpointId,
      });
      await client.query('COMMIT');
      return { requestHandle, files };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { discard = true; });
      throw error;
    } finally { client.release(discard); }
  }
}
