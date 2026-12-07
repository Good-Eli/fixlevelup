/**
 * P07-MAX · реализация исходящего `OutboundChannelAdapter` (`Adapter`) и
 * входящего `InboundChannelAdapter` (docs/P07-MAX-CONTRACT.md §6–§7; AS-MAX-01, MAX-P0-1, P3-3).
 */
import type {
  AdapterCapabilities,
  ChannelProofMethod,
  DeliveryStatus,
  OutboundMessage,
  P07ChannelProof,
  P07ProofAdmission,
  SendResult,
  SendRoute,
} from '@fixlevelup/p03-contracts/p07';
import type { Pool } from 'pg';
import type { SafeLogger } from '../../runtime/safe-logger.js';
import { recordEndpointPermissionEvent } from '../shared/endpoints.js';
import type {
  ConnectionSecretMaterial,
  DownloadedAttachment,
  InboundChannelAdapter,
  InboundRequest,
  OutboundChannelAdapter,
  PlatformAttachmentRef,
  VerifiedEvent,
} from '../shared/ports.js';
import {
  spans as parseFormattedTextSpans,
  type FormattedText,
  type TextSpan,
} from '../shared/typography.js';
import { downloadMaxCdnAttachment, type MaxCdnDownloaderDeps } from './max.cdn-downloader.js';
import { MaxBotApiClient, MaxBotApiError } from './max.client.js';
import { decodeMaxWebhookEnvelope, dedupeKeyForMaxEvent, verifyMaxWebhookSecret } from './max.codec.js';
import { withTx } from './max.inbox.js';
import { escapeMaxMarkdown, MAX_BOT_MESSAGE_MAX_LENGTH } from './max.markdown.js';
import { buildMaxChannelProof } from './max.proof.js';
import { DEFAULT_MAX_ADAPTER_CONFIG, MAX_PROVIDER, type MaxAdapterConfig } from './max.types.js';

export const MAX_ADAPTER_CAPABILITIES: AdapterCapabilities = Object.freeze({
  provider: 'MAX',
  contactProof: Object.freeze({
    available: true,
    methods: Object.freeze(['MAX_BOT_CONTACT', 'MAX_MINIAPP_CONTACT'] as readonly ChannelProofMethod[]),
    requiresPrivateChat: true,
    requiresUserAction: true,
    requiresSignedLaunchParams: false,
  }),
  dedupe: Object.freeze({
    key: Object.freeze(['connectionId', 'chat_id', 'mid']),
    monotonic: false,
    scope: 'CONNECTION',
  }),
  answer: Object.freeze({
    supported: true,
    tokenTtlSeconds: 60,
  }),
  deliveryStatusQuery: false,
  reconciliationKeySupport: false,
  send: Object.freeze({
    maxBytes: 4000,
    idempotency: 'NONE',
  }),
  rateLimitHints: true,
});

function parseFormattedTextJson(decodedUtf8: string): readonly TextSpan[] | null {
  const trimmed = decodedUtf8.trim();
  if (!trimmed.startsWith('[')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length < 1) {
    return null;
  }
  try {
    return parseFormattedTextSpans(parsed as FormattedText);
  } catch {
    return null;
  }
}

function renderMaxMarkdownSpansUnbounded(textSpans: readonly TextSpan[]): string {
  let rendered = '';
  for (const span of textSpans) {
    const escaped = escapeMaxMarkdown(span.text);
    switch (span.kind) {
      case 'plain':
        rendered += escaped;
        break;
      case 'bold':
        rendered += `**${escaped}**`;
        break;
      case 'italic':
        rendered += `*${escaped}*`;
        break;
      case 'code':
        rendered += `\`${escaped}\``;
        break;
      case 'link': {
        const safeUrl = span.url.replaceAll('(', '%28').replaceAll(')', '%29');
        rendered += `[${escaped}](${safeUrl})`;
        break;
      }
    }
  }
  return rendered;
}

/**
 * Безопасно усекает строку до `maxUtf8Bytes` байт UTF-8 без разрыва UTF-16 суррогатных пар
 * и с завершающим `…`, гарантируя соблюдение `MAX_ADAPTER_CAPABILITIES.send.maxBytes` (`4000`).
 */
function stripTrailingUnescapedBackslash(text: string): string {
  let trailingSlashes = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    trailingSlashes += 1;
  }
  return trailingSlashes % 2 === 1 ? text.slice(0, -1) : text;
}

function isEscapedAt(text: string, idx: number): boolean {
  let slashes = 0;
  for (let i = idx - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function findUnescapedOpenBracketBefore(text: string, fromIdx: number): number {
  for (let i = fromIdx - 1; i >= 0; i -= 1) {
    if (text[i] === '[' && !isEscapedAt(text, i)) {
      return i;
    }
  }
  return -1;
}

function computeMarkdownClosers(text: string): string {
  let inCode = false;
  let inBold = false;
  let inItalic = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (!inCode && ch === ']' && text[i + 1] === '(') {
      const closeParen = text.indexOf(')', i + 2);
      if (closeParen !== -1) {
        i = closeParen;
        continue;
      }
    }
    if (ch === '`') {
      inCode = !inCode;
    } else if (!inCode && ch === '*' && text[i + 1] === '*') {
      inBold = !inBold;
      i += 1;
    } else if (!inCode && ch === '*') {
      // Если закрывающий `**` обрезан до одного `*` в конце строки, дозакрываем оставшимся `*`.
      if (inBold && !inItalic && i === text.length - 1) {
        return '*';
      }
      inItalic = !inItalic;
    }
  }
  const closers: string[] = [];
  if (inCode) { closers.push('`'); }
  if (inItalic) { closers.push('*'); }
  if (inBold) { closers.push('**'); }
  return closers.join('');
}

function repairTruncatedMarkdown(text: string, maxBudgetBytes: number): string {
  let safe = stripTrailingUnescapedBackslash(text);
  // Удаляем разорванный хвост Markdown-ссылки `[label](partial-url` с учётом экранированных `\[`
  const lastLinkOpen = safe.lastIndexOf('](');
  if (lastLinkOpen !== -1 && !isEscapedAt(safe, lastLinkOpen)) {
    const closeAfter = safe.indexOf(')', lastLinkOpen + 2);
    if (closeAfter === -1) {
      const bracketOpen = findUnescapedOpenBracketBefore(safe, lastLinkOpen);
      safe = stripTrailingUnescapedBackslash(bracketOpen !== -1 ? safe.slice(0, bracketOpen) : safe.slice(0, lastLinkOpen));
    }
  }
  // Итеративно подбираем закрывающие маркеры после каждого усечения, чтобы не оставлять висячих `*`/`**`/`` ` ``.
  for (let guard = 0; guard < 16; guard += 1) {
    safe = stripTrailingUnescapedBackslash(safe);
    const suffix = computeMarkdownClosers(safe);
    if (suffix.length === 0) {
      return safe;
    }
    const suffixBytes = Buffer.byteLength(suffix, 'utf8');
    if (suffixBytes > maxBudgetBytes) {
      // Бюджет слишком мал для закрывающего маркера — снимаем хвост до баланса.
      const codePoints = Array.from(safe);
      if (codePoints.length === 0) { return ''; }
      codePoints.pop();
      safe = codePoints.join('');
      continue;
    }
    if (Buffer.byteLength(safe, 'utf8') + suffixBytes <= maxBudgetBytes) {
      return `${safe}${suffix}`;
    }
    const codePoints = Array.from(safe);
    while (codePoints.length > 0 && Buffer.byteLength(codePoints.join(''), 'utf8') + suffixBytes > maxBudgetBytes) {
      codePoints.pop();
    }
    safe = codePoints.join('');
  }
  return stripTrailingUnescapedBackslash(safe);
}

function truncateUtf8Safe(text: string, maxUtf8Bytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxUtf8Bytes) {
    return text;
  }
  if (maxUtf8Bytes <= 0) {
    return '';
  }
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  if (maxUtf8Bytes < ellipsisBytes) {
    let accSmall = '';
    let usedSmall = 0;
    for (const cp of text) {
      const cpBytes = Buffer.byteLength(cp, 'utf8');
      if (usedSmall + cpBytes > maxUtf8Bytes) {
        break;
      }
      accSmall += cp;
      usedSmall += cpBytes;
    }
    return accSmall;
  }
  const budget = maxUtf8Bytes - ellipsisBytes;
  let acc = '';
  let usedBytes = 0;
  for (const cp of text) {
    const cpBytes = Buffer.byteLength(cp, 'utf8');
    if (usedBytes + cpBytes > budget) {
      break;
    }
    acc += cp;
    usedBytes += cpBytes;
  }
  const repaired = repairTruncatedMarkdown(acc, budget);
  return `${repaired}${ellipsis}`;
}

/**
 * Декодирует `RenderedNotificationTemplate.body` из микро-AST `FormattedText` JSON
 * с plain UTF-8 fallback (для синтетических шаблонов композиции `T`, `LIVE-P1-3`).
 */
export function renderOutboundMaxBody(body: Uint8Array): string {
  const utf8 = Buffer.from(body).toString('utf8');
  if (utf8.length === 0) {
    return '';
  }
  const astSpans = parseFormattedTextJson(utf8);
  if (astSpans !== null) {
    return truncateUtf8Safe(renderMaxMarkdownSpansUnbounded(astSpans), MAX_BOT_MESSAGE_MAX_LENGTH);
  }
  const escaped = escapeMaxMarkdown(utf8);
  return truncateUtf8Safe(escaped, MAX_BOT_MESSAGE_MAX_LENGTH);
}

export interface MaxChannelAdapterDeps {
  readonly material: ConnectionSecretMaterial;
  readonly resolveMaterial?: (() => ConnectionSecretMaterial) | undefined;
  readonly client: MaxBotApiClient;
  readonly config?: Partial<MaxAdapterConfig> | undefined;
  readonly pool?: Pick<Pool, 'connect'> | undefined;
  readonly logger?: Pick<SafeLogger, 'event'> | undefined;
  readonly cdnDeps?: MaxCdnDownloaderDeps | undefined;
}

export class MaxChannelAdapter implements OutboundChannelAdapter, InboundChannelAdapter {
  private readonly material: ConnectionSecretMaterial;
  private readonly resolveMaterial?: (() => ConnectionSecretMaterial) | undefined;
  private readonly client: MaxBotApiClient;
  private readonly config: MaxAdapterConfig;
  private readonly pool?: Pick<Pool, 'connect'> | undefined;
  private readonly logger?: Pick<SafeLogger, 'event'> | undefined;
  private readonly cdnDeps?: MaxCdnDownloaderDeps | undefined;

  constructor(deps: MaxChannelAdapterDeps) {
    this.material = deps.material;
    this.resolveMaterial = deps.resolveMaterial;
    this.client = deps.client;
    this.config = { ...DEFAULT_MAX_ADAPTER_CONFIG, ...deps.config };
    this.pool = deps.pool;
    this.logger = deps.logger;
    this.cdnDeps = deps.cdnDeps;
  }

  private currentMaterial(): ConnectionSecretMaterial {
    return this.resolveMaterial?.() ?? this.material;
  }

  capabilities(): AdapterCapabilities {
    return MAX_ADAPTER_CAPABILITIES;
  }

  /**
   * Исходящая доставка уведомления outbox (`OutboundChannelAdapter.send`, MAX-P0-1):
   * вызывает `POST /messages?user_id=${encodeURIComponent(route.address)}&disable_link_preview=true`
   * (так как `notifications/handler.ts` передаёт `route.address = endpoint.subject = user_id`).
   */
  async send(route: SendRoute, message: OutboundMessage, signal?: AbortSignal): Promise<SendResult> {
    const material = this.currentMaterial();
    if (route.provider !== MAX_PROVIDER || route.connectionId !== material.connectionId) {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' };
    }
    if (this.config.maintenance) {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: 30_000, failureKind: 'TEMPORARY' };
    }
    const accessToken = material.accessToken;
    if (!accessToken) {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' };
    }

    let renderedText: string;
    try {
      renderedText = renderOutboundMaxBody(message.body);
    } catch {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' };
    }
    if (renderedText.length < 1) {
      return { outcome: 'FAILED', externalMessageId: null, retryAfterMs: null, failureKind: 'PERMANENT' };
    }

    try {
      const sent = await this.client.sendUserMessage({
        connectionId: material.connectionId,
        accessToken,
        userId: route.address,
        payload: {
          text: renderedText,
          format: 'markdown',
        },
        signal,
      });
      return {
        outcome: 'SENT',
        externalMessageId: sent.messageId,
        retryAfterMs: null,
        failureKind: null,
      };
    } catch (error) {
      if (error instanceof MaxBotApiError) {
        if (error.code === 'BLOCKED') {
          this.logger?.event('channel_outbound_blocked');
          await this.recordSendBlocked(route);
        }
        if (error.code === 'UNKNOWN_OUTCOME') {
          return {
            outcome: 'UNKNOWN',
            externalMessageId: null,
            retryAfterMs: null,
            failureKind: 'UNKNOWN_OUTCOME',
          };
        }
        return {
          outcome: 'FAILED',
          externalMessageId: null,
          retryAfterMs: error.retryAfterMs,
          failureKind: error.toSendFailureKind(),
        };
      }
      return {
        outcome: 'UNKNOWN',
        externalMessageId: null,
        retryAfterMs: null,
        failureKind: 'UNKNOWN_OUTCOME',
      };
    }
  }

  queryDelivery(): Promise<DeliveryStatus> {
    return Promise.resolve('UNKNOWN');
  }

  verifyWebhook(raw: InboundRequest, material: ConnectionSecretMaterial): Promise<void> {
    verifyMaxWebhookSecret(raw.headers, material.activeWebhookSecrets);
    return Promise.resolve();
  }

  parseEnvelope(
    raw: InboundRequest,
    material: ConnectionSecretMaterial,
    receivedAt: string,
  ): Promise<VerifiedEvent> {
    return Promise.resolve(decodeMaxWebhookEnvelope(raw, material, receivedAt).event);
  }

  extractProof(event: VerifiedEvent, admission: P07ProofAdmission): P07ChannelProof | null {
    return buildMaxChannelProof(event, admission);
  }

  dedupeKey(event: VerifiedEvent): string {
    return dedupeKeyForMaxEvent(event);
  }

  async downloadAttachment(
    _material: ConnectionSecretMaterial,
    ref: PlatformAttachmentRef,
    limits: { readonly maxBytes: number; readonly timeoutMs: number },
    signal?: AbortSignal,
  ): Promise<DownloadedAttachment> {
    return downloadMaxCdnAttachment(
      ref.fileId,
      {
        allowedCdnHostSuffixes: this.config.allowedCdnHostSuffixes,
        maxBytes: Math.min(limits.maxBytes, this.config.maxDownloadBytes),
        timeoutMs: limits.timeoutMs,
        declaredMime: ref.declaredMime,
        signal,
      },
      { ...this.cdnDeps, logger: this.logger },
    );
  }

  async answerCallback(
    material: ConnectionSecretMaterial,
    actionToken: string,
    toast?: { readonly text: string; readonly showAlert?: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    if (!material.accessToken) {
      throw new MaxBotApiError('PERMANENT', null, null, 'MISSING_ACCESS_TOKEN');
    }
    await this.client.answerCallback({
      connectionId: material.connectionId,
      accessToken: material.accessToken,
      callbackId: actionToken,
      payload: toast ? { notification: toast.text } : {},
      signal,
    });
  }

  private async recordSendBlocked(route: SendRoute): Promise<void> {
    if (this.pool === undefined) { return; }
    try {
      await withTx(this.pool, async (client) => {
        await recordEndpointPermissionEvent(client, {
          connectionId: route.connectionId,
          endpointId: route.endpointId,
          subject: route.address,
          permissionState: 'DENIED',
          sourceKind: 'SEND_BLOCKED_403',
        });
      });
    } catch {
      // Изолированный отказ записи блокировки не должен скрывать классификацию BLOCKED.
    }
  }
}
