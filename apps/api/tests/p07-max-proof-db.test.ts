/**
 * P07-MAX · приёмочный тест доказательств `MAX_BOT_CONTACT` и `MAX_MINIAPP_CONTACT`,
 * разделения потоков `А1` / `continueHistoryAs`, жизненного цикла `CROSS_CHANNEL_CONSENT`
 * (`MAX-01`: `channel_inbox` NULL, scrub вне А2, удержание `P07ChannelProof` в А2,
 * `GIVEN` на `binding.version === 1` / `NEW_HISTORY`, `DECLINED` -> `result_id`),
 * и блокировки `Г3` / `D80` (`MAX-02`) (docs/P07-MAX-CONTRACT.md §4, §8).
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { P07ChannelContext } from '@fixlevelup/p03-contracts/p07';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import { createIntakeBuilderStore, createIntakeBuilderDraftState } from '../src/channels/shared/intake-wizard.js';
import { createPgLivingCardStateStore, createPgUiActionStore } from '../src/channels/shared/living-card-runner.js';
import type { ConnectionSecretMaterial } from '../src/channels/shared/ports.js';
import { confirmNumberPrompt, evaluateNumberPrompt, type EvaluateNumberPromptPorts } from '../src/notifications/number-prompts.js';
import { continueHistory, DEFAULT_ACTIVITY_POLICY, type ContinuationPorts } from '../src/requests/identity/continuation.js';
import { changeCrossChannelConsent, replaceNumber } from '../src/requests/identity/number-change.js';
import {
  claimChannelLink,
  confirmChannelLink,
  issueChannelLink,
  readChannelLink,
  resolveChannelLinkIdByToken,
  spendClaimAttempt,
  type ChannelLinkPorts,
} from '../src/requests/intake/channel-link.js';
import { RequestFailure } from '../src/common/request-failure.js';
import { requestRepresentation } from '../src/requests/intake/effects.js';
import { requestRow } from '../src/requests/intake/store.js';
import { ProofAdmissionService } from '../src/requests/intake/channel-policy.js';
import {
  buildMaxChannelProof,
  createMaxMiniAppContactVerifier,
  extractUniqueTelFromVcf,
  MAX_A2_PROOF_TTL_MS,
  MaxBotApiClient,
  MaxConversationService,
  MaxInboxRepository,
  MaxProofError,
  MaxRateLimiter,
  normalizeMaxPhoneToE164,
  verifyMaxBotContact,
  verifyMaxMiniAppInitData,
} from '../src/channels/max/index.js';
import {
  createMemoryKeySlots,
  createTestKeyring,
  createTestRevocationJournal,
  initReadyGate,
  makeProof,
  seedChannelConnection,
} from './p07-04-test-helpers.js';
import { p07DatabaseIntegration, seedWaitingRequest, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const CONNECTION_ID = '55555555-5555-4555-8555-555555555555';
const SYNTHETIC_ACCESS_KEY = 'synthetic-max-access-key-v1';
const SYNTHETIC_WEBHOOK_SECRET = 'synthetic-max-webhook-secret-v1';

const MATERIAL: ConnectionSecretMaterial = {
  connectionId: CONNECTION_ID,
  provider: 'MAX',
  environment: 'SYNTHETIC',
  activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
  accessToken: SYNTHETIC_ACCESS_KEY,
};

function signInitData(accessToken: string, userId: string, authDateSec: number): string {
  const userJson = `{"id":${userId},"first_name":"Анна"}`;
  const pairs: [string, string][] = [
    ['auth_date', String(authDateSec)],
    ['query_id', 'qry-1'],
    ['user', userJson],
  ];
  const dataCheckString = pairs
    .slice()
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(accessToken, 'utf8').digest();
  const hash = createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest('hex');
  const query = new URLSearchParams([...pairs, ['hash', hash]]).toString();
  return query;
}

/**
 * Подпись контакта Mini App MAX.
 *
 * Документация (https://dev.max.ru/docs/webapps/bridge, «Проверка номера
 * телефона») задаёт ключ как **токен бота напрямую** —
 * `HMAC_SHA256(authDate + phone + userId, botToken)`. Это отличается от
 * `initData`, где ключ производный: `HMAC_SHA256("WebAppData", accessToken)`.
 */
function signMiniAppContact(accessToken: string, userId: string, phoneDigits: string, authDate: number): string {
  const checkString = `authDate=${String(authDate)}\nphone=${phoneDigits}\nuserId=${userId}`;
  return createHmac('sha256', accessToken).update(checkString, 'utf8').digest('hex');
}

/** Прежний (ошибочный) вариант ключа — оставлен для проверки обратной совместимости. */
function signMiniAppContactDerivedKey(
  accessToken: string, userId: string, phoneDigits: string, authDateSec: number,
): string {
  const secretKey = createHmac('sha256', 'WebAppData').update(accessToken, 'utf8').digest();
  const checkString = `authDate=${String(authDateSec)}\nphone=${phoneDigits}\nuserId=${userId}`;
  return createHmac('sha256', secretKey).update(checkString, 'utf8').digest('hex');
}

describe('P07-MAX · верификация MAX_BOT_CONTACT и MAX_MINIAPP_CONTACT', () => {
  it('проверяет MAX_BOT_CONTACT с точным \\r\\n, RFC 6350 folding и отклоняет пересланный контакт без hash', () => {
    const rawVcf = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Тест\r\nTEL;TYPE=CELL:+7900\r\n 1234567\r\nEND:VCARD\r\n';
    const hash = createHmac('sha256', SYNTHETIC_ACCESS_KEY).update(rawVcf, 'utf8').digest('hex');

    const proof = verifyMaxBotContact({
      accessToken: SYNTHETIC_ACCESS_KEY,
      subject: '9007199254740993',
      chatType: 'dialog',
      messageTimestampMs: 1_733_500_000_123,
      contact: {
        vcf_info: rawVcf,
        hash,
        max_info: { user_id: '9007199254740993', name: 'Тест' },
      },
    });
    expect(proof.method).toBe('MAX_BOT_CONTACT');
    expect(proof.numberE164).toBe('+79001234567');
    expect(proof.issuedAt).toBe(new Date(1_733_500_000_123).toISOString());
    expect(proof.senderLink).toEqual({ kind: 'MAX_BOT_HMAC', hmacVerified: true });

    // Сериализованный `"max_info": null` не бросает TypeError и проходит верификацию при валидных HMAC и vcf_info
    const contactWithNullMaxInfo = JSON.parse(
      JSON.stringify({ vcf_info: rawVcf, hash, max_info: null }),
    ) as Parameters<typeof verifyMaxBotContact>[0]['contact'];
    const proofNullMaxInfo = verifyMaxBotContact({
      accessToken: SYNTHETIC_ACCESS_KEY,
      subject: '9007199254740993',
      chatType: 'dialog',
      messageTimestampMs: 1_733_500_000_123,
      contact: contactWithNullMaxInfo,
    });
    expect(proofNullMaxInfo.method).toBe('MAX_BOT_CONTACT');
    expect(proofNullMaxInfo.numberE164).toBe('+79001234567');
    expect(proofNullMaxInfo.senderLink).toEqual({ kind: 'MAX_BOT_HMAC', hmacVerified: true });

    // Отсутствие hash (пересланный контакт) -> CHANNEL_PROOF_REQUIRED
    expect(() =>
      verifyMaxBotContact({
        accessToken: SYNTHETIC_ACCESS_KEY,
        subject: '9007199254740993',
        chatType: 'dialog',
        messageTimestampMs: 1_733_500_000_123,
        contact: { vcf_info: rawVcf },
      }),
    ).toThrow(MaxProofError);

    // Чужой max_info.user_id -> CHANNEL_PROOF_REQUIRED
    expect(() =>
      verifyMaxBotContact({
        accessToken: SYNTHETIC_ACCESS_KEY,
        subject: '9007199254740993',
        chatType: 'dialog',
        messageTimestampMs: 1_733_500_000_123,
        contact: { vcf_info: rawVcf, hash, max_info: { user_id: '111111' } },
      }),
    ).toThrow(MaxProofError);

    // Несколько различающихся TEL -> CHANNEL_PROOF_REQUIRED
    const twoTelVcf = 'BEGIN:VCARD\r\nTEL:+79001112233\r\nTEL:+79009998877\r\nEND:VCARD';
    const twoTelHash = createHmac('sha256', SYNTHETIC_ACCESS_KEY).update(twoTelVcf, 'utf8').digest('hex');
    expect(() =>
      verifyMaxBotContact({
        accessToken: SYNTHETIC_ACCESS_KEY,
        subject: '9007199254740993',
        chatType: 'dialog',
        messageTimestampMs: 1_733_500_000_123,
        contact: { vcf_info: twoTelVcf, hash: twoTelHash },
      }),
    ).toThrow(MaxProofError);
  });

  it('проверяет MAX_MINIAPP_CONTACT (без дублей ключей, секунды authDate, REFUSED) и собирает P07ChannelProof', async () => {
    const authSec = 1_733_500_000;
    const receivedAt = new Date((authSec + 10) * 1000).toISOString();
    const userId = '9007199254740001';
    const initData = signInitData(SYNTHETIC_ACCESS_KEY, userId, authSec);
    const contactHash = signMiniAppContact(SYNTHETIC_ACCESS_KEY, userId, '79001234567', authSec);
    const verifier = createMaxMiniAppContactVerifier({
      now: () => new Date((authSec + 10) * 1000),
    });

    const ok = await verifier.verifyAndNormalizeContact(MATERIAL, {
      initData,
      contact: { phone: '+79001234567', authDate: String(authSec), hash: contactHash },
      expectedSubject: userId,
      rawBody: Buffer.from('{"ok":1}', 'utf8'),
      receivedAt,
    });
    expect(ok.kind).toBe('PROOF');
    if (ok.kind !== 'PROOF') { throw new Error('expected PROOF'); }
    expect(ok.extracted.method).toBe('MAX_MINIAPP_CONTACT');
    expect(ok.extracted.numberE164).toBe('+79001234567');
    expect(ok.extracted.issuedAt).toBe(new Date(authSec * 1000).toISOString());

    const built = buildMaxChannelProof(
      {
        provider: 'MAX',
        connectionId: CONNECTION_ID,
        subject: userId,
        payloadSha256: ok.payloadSha256,
        proof: ok.extracted,
      },
      {
        receivedAt,
        validUntil: new Date((authSec + 900) * 1000).toISOString(),
        fresh: true,
      },
    );
    expect(built?.method).toBe('MAX_MINIAPP_CONTACT');

    // Отказ клиента делиться номером -> REFUSED
    const refused = await verifier.verifyAndNormalizeContact(MATERIAL, {
      initData,
      error: 'user_refused_provide_phone_number',
      rawBody: Buffer.from('{"error":"user_refused_provide_phone_number"}', 'utf8'),
      receivedAt,
    });
    expect(refused).toEqual({ kind: 'REFUSED', subject: userId });

    // Дубль ключа в initData -> отказ
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData: `${initData}&auth_date=${String(authSec)}`,
        error: 'user_refused_provide_phone_number',
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(MaxProofError);

    // Миллисекунды в authDate: клиент MAX (`WebApp.requestContact()`) присылает
    // 13 цифр (живой прогон 09.12.2026, веб и Android). Момент времени тот же,
    // подпись — над исходным значением в миллисекундах.
    const contactAuthDateMs = authSec * 1000;
    const contactHashMs = signMiniAppContact(
      SYNTHETIC_ACCESS_KEY, userId, '79001234567', contactAuthDateMs,
    );
    const acceptedMs = await verifier.verifyAndNormalizeContact(MATERIAL, {
      initData,
      contact: { phone: '+79001234567', authDate: String(contactAuthDateMs), hash: contactHashMs },
      rawBody: Buffer.from('{}', 'utf8'),
      receivedAt,
    });
    expect(acceptedMs.kind).toBe('PROOF');
    // Нормализация к секундам: `issuedAt` — тот же момент, что и у секундного варианта.
    expect(acceptedMs.kind === 'PROOF' ? acceptedMs.extracted.issuedAt : null)
      .toBe(new Date(authSec * 1000).toISOString());

    // Прежний производный ключ (`HMAC("WebAppData", token)`) продолжает
    // приниматься: доказательства, выпущенные до 09.12.2026, не должны
    // становиться недействительными.
    const derivedHash = signMiniAppContactDerivedKey(
      SYNTHETIC_ACCESS_KEY, userId, '79001234567', authSec,
    );
    const acceptedDerived = await verifier.verifyAndNormalizeContact(MATERIAL, {
      initData,
      contact: { phone: '+79001234567', authDate: String(authSec), hash: derivedHash },
      rawBody: Buffer.from('{}', 'utf8'),
      receivedAt,
    });
    expect(acceptedDerived.kind).toBe('PROOF');

    // Ни один из ключей не принимает подпись от ЧУЖОГО токена.
    const foreignHash = signMiniAppContact('foreign-token', userId, '79001234567', authSec);
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData,
        contact: { phone: '+79001234567', authDate: String(authSec), hash: foreignHash },
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(MaxProofError);

    // Чужой expectedSubject !== trustedUserId -> MINIAPP_INIT_DATA_INVALID
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData,
        contact: { phone: '+79001234567', authDate: String(authSec), hash: contactHash },
        expectedSubject: '9007199254749999',
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'MINIAPP_INIT_DATA_INVALID' }));

    // Невалидный contact HMAC -> CHANNEL_PROOF_REQUIRED
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData,
        contact: { phone: '+79001234567', authDate: String(authSec), hash: '0'.repeat(64) },
        expectedSubject: userId,
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'CHANNEL_PROOF_REQUIRED' }));

    // Невалидный initData HMAC -> MINIAPP_INIT_DATA_INVALID
    const badInitData = signInitData('synthetic-max-wrong-token', userId, authSec);
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData: badInitData,
        contact: { phone: '+79001234567', authDate: String(authSec), hash: contactHash },
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'MINIAPP_INIT_DATA_INVALID' }));

    // Просроченный auth_date в initData (> 900с) -> MINIAPP_INIT_DATA_EXPIRED
    const expiredAuthSec = authSec - 950;
    const expiredInitData = signInitData(SYNTHETIC_ACCESS_KEY, userId, expiredAuthSec);
    const expiredContactHash = signMiniAppContact(SYNTHETIC_ACCESS_KEY, userId, '79001234567', expiredAuthSec);
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData: expiredInitData,
        contact: { phone: '+79001234567', authDate: String(expiredAuthSec), hash: expiredContactHash },
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'MINIAPP_INIT_DATA_EXPIRED' }));

    // Future-skew auth_date в initData (> +60с) -> MINIAPP_INIT_DATA_INVALID
    const futureAuthSec = authSec + 120;
    const futureInitData = signInitData(SYNTHETIC_ACCESS_KEY, userId, futureAuthSec);
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData: futureInitData,
        contact: { phone: '+79001234567', authDate: String(authSec), hash: contactHash },
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'MINIAPP_INIT_DATA_INVALID' }));

    // Future-skew authDate в contact (> +60с) -> MINIAPP_INIT_DATA_INVALID
    const futureContactHash = signMiniAppContact(SYNTHETIC_ACCESS_KEY, userId, '79001234567', futureAuthSec);
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData,
        contact: { phone: '+79001234567', authDate: String(futureAuthSec), hash: futureContactHash },
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'MINIAPP_INIT_DATA_INVALID' }));
  });

  it('аудит-регрессия: нормализация телефона, RFC 6350 group/quoted-colon TEL, порядок проверки forged contact.hash, control chars и non-dialog chatAddress', async () => {
    for (const badPhone of ['+79991234567;ext=99', 'abc+79991234567', '9991234567']) {
      expect(() => normalizeMaxPhoneToE164(badPhone)).toThrow(
        expect.objectContaining({ code: 'CHANNEL_PROOF_REQUIRED' }),
      );
    }

    expect(extractUniqueTelFromVcf('BEGIN:VCARD\r\nitem1.TEL:+79991234567\r\nEND:VCARD')).toBe('+79991234567');
    expect(() =>
      extractUniqueTelFromVcf('BEGIN:VCARD\r\nTEL:+79991112233\r\nitem1.TEL:+79994445566\r\nEND:VCARD'),
    ).toThrow(expect.objectContaining({ code: 'CHANNEL_PROOF_REQUIRED' }));
    expect(extractUniqueTelFromVcf('BEGIN:VCARD\r\nTEL;X-LABEL="a:b":+79991234567\r\nEND:VCARD')).toBe('+79991234567');

    const authSec = 1_733_500_000;
    const receivedAt = new Date((authSec + 10) * 1000).toISOString();
    const userId = '9007199254740009';
    const freshInitData = signInitData(SYNTHETIC_ACCESS_KEY, userId, authSec);
    const verifier = createMaxMiniAppContactVerifier({
      now: () => new Date((authSec + 10) * 1000),
    });

    // Поддельный contact.hash при просроченном contact.authDate обязан давать CHANNEL_PROOF_REQUIRED, а не MINIAPP_INIT_DATA_EXPIRED
    await expect(
      verifier.verifyAndNormalizeContact(MATERIAL, {
        initData: freshInitData,
        contact: { phone: '+79991234567', authDate: String(authSec - 2000), hash: 'f'.repeat(64) },
        rawBody: Buffer.from('{}', 'utf8'),
        receivedAt,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'CHANNEL_PROOF_REQUIRED' }));

    // verifyMaxMiniAppInitData вычищает управляющие символы (\n/\r) из displayName
    const secretKey = createHmac('sha256', 'WebAppData').update(SYNTHETIC_ACCESS_KEY, 'utf8').digest();
    const buildSignedInitData = (extraPairs: readonly [string, string][]): string => {
      const sorted = extraPairs
        .slice()
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const checkString = sorted.map(([k, v]) => `${k}=${v}`).join('\n');
      const h = createHmac('sha256', secretKey).update(checkString, 'utf8').digest('hex');
      return new URLSearchParams([...sorted, ['hash', h]]).toString();
    };

    const ctrlInitData = buildSignedInitData([
      ['auth_date', String(authSec)],
      ['query_id', 'qry-ctrl'],
      ['user', JSON.stringify({ id: Number(userId), first_name: 'Анна\n\rИванова' })],
    ]);
    const verifiedCtrl = verifyMaxMiniAppInitData(SYNTHETIC_ACCESS_KEY, ctrlInitData, {
      now: () => new Date((authSec + 10) * 1000),
    });
    expect(verifiedCtrl.displayName).toBe('Анна Иванова');
    expect(verifiedCtrl.displayName).not.toMatch(/[\r\n]/u);

    // При chat.type !== 'dialog' chatAddress не пробрасывается
    const groupInitData = buildSignedInitData([
      ['auth_date', String(authSec)],
      ['chat', JSON.stringify({ id: -700111222333, type: 'chat' })],
      ['query_id', 'qry-group'],
      ['user', `{"id":${userId},"first_name":"Анна"}`],
    ]);
    const contactHash = signMiniAppContact(SYNTHETIC_ACCESS_KEY, userId, '79991234567', authSec);
    const groupProof = await verifier.verifyAndNormalizeContact(MATERIAL, {
      initData: groupInitData,
      contact: { phone: '+79991234567', authDate: String(authSec), hash: contactHash },
      rawBody: Buffer.from('{"ok":1}', 'utf8'),
      receivedAt,
    });
    expect(groupProof.kind).toBe('PROOF');
    if (groupProof.kind !== 'PROOF') { throw new Error('expected PROOF'); }
    expect('chatAddress' in groupProof).toBe(false);
  });
});

p07DatabaseIntegration('P07-MAX · БД А1 vs continueHistoryAs, MAX-01 и MAX-02', () => {
  let fixture: P07Fixture;
  let connectionId = '';
  let crossDocVersionId = '';
  const ring = createTestKeyring();

  beforeAll(async () => {
    fixture = await startP07Database();
    connectionId = await seedChannelConnection(fixture, 'MAX', 'SYNTHETIC');
    crossDocVersionId = await fixture.basis(async (client) => {
      const documentId = randomUUID();
      const versionId = randomUUID();
      const body = 'Synthetic cross-channel consent for P07-MAX proof suite';
      await client.query(`INSERT INTO foundation.legal_documents(id, purpose, kind)
        VALUES ($1, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM')`, [documentId]);
      await client.query(`INSERT INTO foundation.legal_document_versions
          (id, document_id, purpose, kind, version, title, body, checksum, legal_basis, source_ref, reviewed_by)
        VALUES ($1, $2, 'CROSS_CHANNEL_IDENTITY', 'CONSENT_FORM', 1, 'Synthetic consent', $3,
          encode(sha256(convert_to($3, 'UTF8')), 'hex'), 'synthetic basis', 'synthetic:p07-max', $4)`,
      [versionId, documentId, body, fixture.staffId]);
      await client.query('UPDATE foundation.legal_documents SET current_version_id = $2 WHERE id = $1', [documentId, versionId]);
      return versionId;
    });
  }, 120_000);

  afterAll(async () => {
    await fixture.close();
  }, 30_000);

  it('MAX-01: разделяет А1 и continueHistoryAs; GIVEN на binding.version === 1 при NEW_HISTORY; DECLINED пишет changeRow.id; scrub вне А2 и удержание proof в А2', async () => {
    const keySlots = createMemoryKeySlots('SYNTHETIC');
    const journal = createTestRevocationJournal();
    const gate = await initReadyGate(fixture, journal);
    const cipher = createChannelInlineCipher(ring);
    const inboxRepo = new MaxInboxRepository(cipher);
    const builderStore = createIntakeBuilderStore(fixture.runtime, cipher);

    const contPorts: ContinuationPorts = {
      ring,
      keySlots,
      revocationGate: gate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
    };

    const subjectA = '9007199254741001';
    const ctxA: P07ChannelContext = { provider: 'MAX', connectionId, subject: subjectA, environment: 'SYNTHETIC' };
    const proofA = makeProof(ctxA, '+79001112233');

    // 1. NEW_HISTORY: continueHistory ставит CONSENT_REQUIRED на binding.version === 1
    const contRes = await fixture.asRuntime((client) =>
      continueHistory(client, contPorts, {
        claim: { context: ctxA, proof: proofA },
        key: `cont-${randomUUID()}`,
      }),
    );
    expect(contRes.result.reason).toBe('NEW_HISTORY');
    expect(contRes.result.bindingVersion).toBe(1);

    // Сохраняем proof в AWAIT_CROSS_CONSENT (имитируя шаг после scrub channel_inbox)
    const savedConsentState = await fixture.asRuntime((client) =>
      inboxRepo.saveAwaitCrossConsentState(client, {
        connectionId,
        subject: subjectA,
        payload: {
          pendingProof: proofA,
          nextIntent: 'MAIN_MENU',
          expectedBindingVersion: 1,
        },
      }),
    );

    // GIVEN на binding.version === 1 при NEW_HISTORY проходит БЕЗ ложного 409 CHANNEL_PROOF_STALE
    await fixture.asRuntime(async (client) => {
      await changeCrossChannelConsent(
        client,
        { ring, revocationJournal: journal, revocationGate: gate },
        {
          action: 'GIVEN',
          claim: { context: ctxA, proof: proofA },
          documentVersionId: crossDocVersionId,
          expectedBindingVersion: 1,
          evidenceRef: randomUUID(),
          key: `consent-given-${randomUUID()}`,
        },
      );
      // Вне А2 состояние немедленно затирается через SCRUB
      const scrubbed = await inboxRepo.scrubAwaitCrossConsentState(client, {
        connectionId,
        subject: subjectA,
        expectedId: savedConsentState.stateId,
        expectedVersion: savedConsentState.stateVersion,
        mode: 'SCRUB',
      });
      expect(scrubbed).toBe(true);
    });

    const reloadedAfterScrub = await fixture.asRuntime((client) =>
      inboxRepo.loadAwaitCrossConsentState(client, { connectionId, subject: subjectA }),
    );
    expect(reloadedAfterScrub).toBeNull();

    // 2. Второй аккаунт: DECLINED пишет changeRow.id в identity_command_results.result_id и удерживает proof в IntakeBuilderDraftState для А2
    const subjectB = '9007199254741002';
    const ctxB: P07ChannelContext = { provider: 'MAX', connectionId, subject: subjectB, environment: 'SYNTHETIC' };
    const proofB = makeProof(ctxB, '+79002223344');

    await fixture.asRuntime((client) =>
      continueHistory(client, contPorts, {
        claim: { context: ctxB, proof: proofB },
        key: `cont-b-${randomUUID()}`,
      }),
    );

    const declinedKey = `consent-declined-${randomUUID()}`;
    await fixture.asRuntime((client) =>
      changeCrossChannelConsent(
        client,
        { ring, revocationJournal: journal, revocationGate: gate },
        {
          action: 'DECLINED',
          context: ctxB,
          expectedBindingVersion: 1,
          evidenceRef: randomUUID(),
          key: declinedKey,
        },
      ),
    );

    // Проверяем identity_command_results.result_id указывает на changeRow.id
    const { rows: [cmdRow] } = await fixture.migrator.query<{ result_id: string }>(
      `SELECT r.result_id
         FROM foundation.identity_command_results r
         JOIN foundation.channel_binding_consent_changes c ON c.id = r.result_id
        WHERE c.action = 'DECLINED'
        LIMIT 1`,
    );
    expect(cmdRow?.result_id).toBeTruthy();

    // Удержание зашифрованного proof в IntakeBuilderDraftState для А2 и последующий scrub
    const draftState = createIntakeBuilderDraftState({ connectionId, subject: subjectB, proof: proofB });
    const draftVer = await builderStore.save(draftState);
    const loadedBuilder = await builderStore.load(connectionId, subjectB);
    expect(loadedBuilder?.proof?.number).toBe('+79002223344');
    if (!loadedBuilder) { throw new Error('expected loadedBuilder'); }

    const scrubBuilder = await builderStore.scrubOrDelete({
      connectionId,
      subject: subjectB,
      expectedId: loadedBuilder.id,
      expectedVersion: draftVer,
      mode: 'SCRUB',
    });
    expect(scrubBuilder).toBe(true);
    expect(await builderStore.load(connectionId, subjectB)).toBeNull();
  });

  it('А1 (resolveChannelLinkIdByToken + claimChannelLink + confirmChannelLink) не вызывает CROSS_CHANNEL_CONSENT до confirmChannelLink, а после confirmChannelLink завершает пост-А1 согласие в реальной БД без двойного цикла', async () => {
    const keySlots = createMemoryKeySlots('SYNTHETIC');
    const journal = createTestRevocationJournal();
    const gate = await initReadyGate(fixture, journal);
    const linkPorts: ChannelLinkPorts = {
      ring,
      environment: 'SYNTHETIC',
      channelEnvironment: 'SYNTHETIC',
      keySlots,
      revocationGate: gate,
      activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
      policyId: fixture.policyId,
      workflow: () => Promise.resolve('wf-r2-p05-v1'),
      linkTtlMs: 900_000,
      claimAttempts: 5,
      permits: () => Promise.resolve({ platform: true, optIn: true }),
      readiness: () => Promise.resolve({ connectionId }),
      consentDocumentVersion: () => Promise.resolve(fixture.consentDocumentVersionId),
    };

    const waiting = await seedWaitingRequest(fixture, { provider: 'MAX' });
    const issued = await fixture.asRuntime(async (client) => {
      const preview = await requestRow(client, waiting.requestId, false);
      if (!preview) { throw new Error('expected waiting request row'); }
      return issueChannelLink(client, linkPorts, {
        requestId: waiting.requestId,
        session: { sessionId: waiting.sessionId, recheck: () => Promise.resolve(new Date()) },
        key: randomUUID(),
        ifMatch: requestRepresentation('F', preview, true).etag,
      });
    });
    const linkId = issued.linkId;
    const rawToken = issued.token;

    const resolvedId = await fixture.asRuntime((client) => resolveChannelLinkIdByToken(client, ring, rawToken));
    expect(resolvedId.linkId).toBe(linkId);

    const subject = '9007199254741003';
    const sentPayloads: string[] = [];
    const client = new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (url, init) => {
        sentPayloads.push(`${url}:${init.body ?? ''}`);
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-${String(sentPayloads.length)}` } } })),
        });
      },
    });
    const cipher = createChannelInlineCipher(ring);
    const inboxRepo = new MaxInboxRepository(cipher);
    const builderStore = createIntakeBuilderStore(fixture.runtime, cipher);
    let consentCalled = false;

    const service = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...MATERIAL, connectionId },
      client,
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions: createPgUiActionStore(fixture.runtime),
      inboxRepo,
      builderStore,
      admitProof: (c, inp) => ProofAdmissionService.admitForEvent(c, inp).then((r) => ({
        admission: r.admission,
        admissionRecordId: r.admissionRecordId ?? randomUUID(),
      })),
      identity: {
        resolveLinkByToken: async (c, tok) => {
          const found = await resolveChannelLinkIdByToken(c, ring, tok);
          return { linkId: found.linkId, token: tok };
        },
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: async (c, inp) => {
          const attempt = await fixture.asRuntime((tx) =>
            spendClaimAttempt(tx, linkPorts, {
              linkId: inp.linkId,
              token: inp.token,
              channel: inp.context,
            }),
          );
          await claimChannelLink(c, linkPorts, {
            linkId: inp.linkId,
            token: inp.token,
            channel: inp.context,
            proof: inp.proof,
            key: randomUUID(),
            acceptedTerms: true,
            consentDocumentVersionId: fixture.consentDocumentVersionId,
            consentEvidenceRef: randomUUID(),
            attempt,
          });
        },
        continueHistory: async (c, inp) => {
          if (inp.proof !== undefined) {
            const r = await continueHistory(c, {
              ring, keySlots, revocationGate: gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY,
            }, { claim: { context: inp.context, proof: inp.proof }, key: `cont-${randomUUID()}` });
            const { rows: [bRow] } = await c.query<{ binding_version: number; cross_channel_mode: 'CONSENT_REQUIRED' | 'ALLOWED' | 'LOCAL_ONLY' }>(
              `SELECT binding_version, cross_channel_mode FROM foundation.endpoint_bindings WHERE id = $1::uuid`,
              [r.bindingId],
            );
            return {
              endpointId: r.endpointId,
              bindingId: r.bindingId,
              bindingVersion: bRow?.binding_version ?? r.result.bindingVersion,
              crossChannelMode: bRow?.cross_channel_mode ?? 'CONSENT_REQUIRED',
            };
          }
          const { rows: [existing] } = await c.query<{
            endpoint_id: string;
            binding_id: string | null;
            binding_version: number | null;
            cross_channel_mode: 'CONSENT_REQUIRED' | 'ALLOWED' | 'LOCAL_ONLY' | null;
          }>(
            `SELECT ce.id AS endpoint_id, eb.id AS binding_id, eb.binding_version, eb.cross_channel_mode
               FROM foundation.channel_endpoints ce
               LEFT JOIN foundation.endpoint_bindings eb ON eb.endpoint_id = ce.id AND eb.state = 'ACTIVE'
              WHERE ce.connection_id = $1::uuid AND ce.subject = $2::varchar
              LIMIT 1`,
            [inp.context.connectionId, inp.context.subject],
          );
          return {
            endpointId: existing?.endpoint_id ?? null,
            bindingId: existing?.binding_id ?? null,
            bindingVersion: existing?.binding_version ?? null,
            crossChannelMode: existing?.cross_channel_mode ?? null,
          };
        },
        changeCrossChannelConsent: async (c, inp) => {
          consentCalled = true;
          if (inp.action === 'GIVEN') {
            if (!inp.proof) { throw new Error('expected proof for GIVEN'); }
            await changeCrossChannelConsent(
              c,
              { ring, revocationJournal: journal, revocationGate: gate },
              {
                action: 'GIVEN',
                claim: { context: inp.context, proof: inp.proof },
                documentVersionId: crossDocVersionId,
                expectedBindingVersion: inp.expectedBindingVersion,
                evidenceRef: randomUUID(),
                key: inp.idempotencyKey,
              },
            );
            return;
          }
          await changeCrossChannelConsent(
            c,
            { ring, revocationJournal: journal, revocationGate: gate },
            {
              action: 'DECLINED',
              context: inp.context,
              expectedBindingVersion: inp.expectedBindingVersion,
              evidenceRef: randomUUID(),
              key: inp.idempotencyKey,
            },
          );
        },
        confirmNumberPrompt: () => Promise.resolve({ promptId: '', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-1' }),
      },
    });

    // bot_started с payload link_<token>
    await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `start-${randomUUID()}`,
        kind: 'LIFECYCLE',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'a'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: 'ALLOWED',
        attachments: [],
      },
      {
        updateType: 'bot_started',
        timestampMs: Date.now(),
        startPayload: `link_${rawToken}`,
        displayName: 'Олег',
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    );

    // Контакт в А1 -> claimChannelLink БЕЗ CROSS_CHANNEL_CONSENT
    const res = await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `contact-a1-${randomUUID()}`,
        kind: 'CONTACT',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'b'.repeat(64),
        proof: {
          method: 'MAX_BOT_CONTACT',
          numberE164: '+79003334455',
          issuedAt: new Date(Date.now() - 1000).toISOString(),
          senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: true },
          platformExpiresAt: null,
        },
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now() - 1000,
        startPayload: null,
        displayName: 'Олег',
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now() - 1000,
        extractedProof: null,
        proofError: null,
      },
    );

    expect(res.screenKind).toBe('MAIN_MENU');
    expect(consentCalled).toBe(false);

    // Реальное завершение А1 на веб F-сессии: readChannelLink -> confirmChannelLink создаёт MAX binding в CONSENT_REQUIRED
    const linkSession = { sessionId: waiting.sessionId, recheck: () => Promise.resolve(new Date()) };
    const confirmed = await fixture.asRuntime(async (tx) => {
      const linkView = await readChannelLink(tx, linkPorts, {
        requestId: waiting.requestId,
        linkId,
        session: linkSession,
      });
      expect(linkView.state).toBe('CLAIMED');
      expect(linkView.nextAction).toBe('CONFIRM');
      if (linkView.candidateVersion === null || linkView.pairing === null) {
        throw new Error('expected claimed candidateVersion and pairing');
      }
      const preview = await requestRow(tx, waiting.requestId, false);
      if (!preview) { throw new Error('expected waiting request row before confirm'); }
      return confirmChannelLink(tx, linkPorts, {
        linkId,
        session: linkSession,
        candidateVersion: linkView.candidateVersion,
        pairing: linkView.pairing,
        confirmed: true,
        key: randomUUID(),
        ifMatch: requestRepresentation('F', preview, true).etag,
      });
    });
    expect(confirmed.state).toBe('CONFIRMED');

    const { rows: [bindingBeforeConsent] } = await fixture.migrator.query<{
      cross_channel_mode: string;
      binding_version: number;
    }>(
      `SELECT eb.cross_channel_mode, eb.binding_version
         FROM foundation.endpoint_bindings eb
         JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
        WHERE ce.connection_id = $1::uuid AND ce.subject = $2 AND eb.state = 'ACTIVE'`,
      [connectionId, subject],
    );
    expect(bindingBeforeConsent).toEqual({ cross_channel_mode: 'CONSENT_REQUIRED', binding_version: 1 });

    // Следующее текстовое сообщение в MAX -> CROSS_CHANNEL_CONSENT с needsFreshContact: true (request_contact) и персистом pendingPostA1Consent
    const postA1MsgRes = await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `post-a1-msg-${randomUUID()}`,
        kind: 'MESSAGE',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'c'.repeat(64),
        proof: null,
        textBody: 'проверить статус',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: 'Олег',
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    expect(postA1MsgRes.screenKind).toBe('CROSS_CHANNEL_CONSENT');
    const postA1CardPayload = sentPayloads.findLast((p) => !p.includes('"attachments":[]'));
    expect(postA1CardPayload).toContain('"type":"request_contact"');
    const persistedPostA1 = await builderStore.load(connectionId, subject);
    expect(persistedPostA1?.pendingFlow).toEqual({
      kind: 'G1_INVITE',
      resolvedId: 'POST_A1_CONSENT',
      token: '1',
      ifMatch: 'MAIN_MENU',
    });

    // Одно касание MAX_BOT_CONTACT -> реальный changeCrossChannelConsent('GIVEN') в БД без двойного цикла согласия
    const consentContactRes = await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `post-a1-contact-${randomUUID()}`,
        kind: 'CONTACT',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'd'.repeat(64),
        proof: {
          method: 'MAX_BOT_CONTACT',
          numberE164: '+79003334455',
          issuedAt: new Date(Date.now() - 500).toISOString(),
          senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: true },
          platformExpiresAt: null,
        },
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now() - 500,
        startPayload: null,
        displayName: 'Олег',
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now() - 500,
        extractedProof: null,
        proofError: null,
      },
    );
    expect(consentContactRes.screenKind).toBe('MAIN_MENU');
    expect(consentCalled).toBe(true);
    expect(await builderStore.load(connectionId, subject)).toBeNull();

    const { rows: [bindingAfterConsent] } = await fixture.migrator.query<{
      cross_channel_mode: string;
      binding_version: number;
    }>(
      `SELECT eb.cross_channel_mode, eb.binding_version
         FROM foundation.endpoint_bindings eb
         JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
        WHERE ce.connection_id = $1::uuid AND ce.subject = $2 AND eb.state = 'ACTIVE'`,
      [connectionId, subject],
    );
    expect(bindingAfterConsent).toEqual({ cross_channel_mode: 'ALLOWED', binding_version: 2 });

    // Повторное текстовое сообщение больше не показывает CROSS_CHANNEL_CONSENT (нет двойного цикла)
    const followUpRes = await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `post-a1-after-${randomUUID()}`,
        kind: 'MESSAGE',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'e'.repeat(64),
        proof: null,
        textBody: 'спасибо',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: 'Олег',
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    expect(followUpRes.screenKind).toBe('MAIN_MENU');
  });

  it('MAX-02: replaceNumber для MAX -> deny(IDENTITY_CONFLICT), confirmNumberPrompt на старом номере -> DISMISSED + maxNewProfileHint: true', async () => {
    const keySlots = createMemoryKeySlots('SYNTHETIC');
    const journal = createTestRevocationJournal();
    const gate = await initReadyGate(fixture, journal);
    const tgConnectionId = await seedChannelConnection(fixture, 'TG', 'SYNTHETIC');

    const subject = '9007199254741004';
    const ctx: P07ChannelContext = { provider: 'MAX', connectionId, subject, environment: 'SYNTHETIC' };
    const tgCtx: P07ChannelContext = { provider: 'TG', connectionId: tgConnectionId, subject: '700100200', environment: 'SYNTHETIC' };
    const oldProof = makeProof(ctx, '+79005556677');
    const newProof = makeProof(ctx, '+79008889900');
    const tgOldProof = makeProof(tgCtx, '+79005556677');

    // Создаём привязку MAX со старым номером +79005556677 (и даём согласие на общую историю)
    const cont = await fixture.asRuntime(async (client) => {
      const c = await continueHistory(
        client,
        { ring, keySlots, revocationGate: gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY },
        { claim: { context: ctx, proof: oldProof }, key: `cont-max02-${randomUUID()}` },
      );
      await changeCrossChannelConsent(
        client,
        { ring, revocationJournal: journal, revocationGate: gate },
        {
          action: 'GIVEN',
          claim: { context: ctx, proof: oldProof },
          documentVersionId: crossDocVersionId,
          expectedBindingVersion: 1,
          evidenceRef: randomUUID(),
          key: `consent-max02-${randomUUID()}`,
        },
      );
      return c;
    });

    // Прямой вызов replaceNumber для MAX строго заблокирован
    await expect(
      fixture.asRuntime((client) =>
        replaceNumber(
          client,
          { ring, keySlots, revocationJournal: journal, revocationGate: gate },
          { newClaim: { context: ctx, proof: newProof }, expectedBindingVersion: 2, key: `rep-${randomUUID()}` },
        ),
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'IDENTITY_CONFLICT' }));

    // Привязываем второй канал TG к той же identity и меняем номер через TG -> открывается D80 промпт для MAX
    await fixture.asRuntime((client) =>
      continueHistory(
        client,
        { ring, keySlots, revocationGate: gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY },
        { claim: { context: tgCtx, proof: tgOldProof }, key: `cont-tg02-${randomUUID()}` },
      ),
    );
    const { rows: [dbClock] } = await fixture.migrator.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    const tgNewProof = makeProof(tgCtx, '+79008889900', { issuedAt: dbClock?.now ?? new Date() });
    await fixture.asRuntime((client) =>
      replaceNumber(
        client,
        { ring, keySlots, revocationJournal: journal, revocationGate: gate },
        { newClaim: { context: tgCtx, proof: tgNewProof }, expectedBindingVersion: 1, key: `rep-tg-${randomUUID()}` },
      ),
    );

    const promptPorts: EvaluateNumberPromptPorts = {
      ring,
      keySlots,
      environment: 'SYNTHETIC',
      gate,
    };

    const evalCheck = await fixture.asRuntime((client) => evaluateNumberPrompt(client, promptPorts, cont.endpointId));
    if (!evalCheck) { throw new Error('expected D80 number prompt for MAX endpoint'); }
    const promptId = evalCheck.promptId;

    const confirmKey = `max-d80-${randomUUID()}`;
    const confirmRes = await confirmNumberPrompt(
      fixture.runtime,
      { ...promptPorts, revocationJournal: journal },
      {
        context: ctx,
        promptId,
        proof: oldProof,
        idempotencyKey: confirmKey,
      },
    );
    expect(confirmRes).toEqual({
      promptId,
      state: 'DISMISSED',
      replaced: false,
      replayed: false,
      maxNewProfileHint: true,
    });

    // Повторный идентичный вызов confirmNumberPrompt -> replayed: true + maxNewProfileHint: true
    const replayRes = await confirmNumberPrompt(
      fixture.runtime,
      { ...promptPorts, revocationJournal: journal },
      {
        context: ctx,
        promptId,
        proof: oldProof,
        idempotencyKey: confirmKey,
      },
    );
    expect(replayRes).toEqual({
      promptId,
      state: 'DISMISSED',
      replaced: false,
      replayed: true,
      maxNewProfileHint: true,
    });

    // MaxConversationService рендерит спокойную карточку-подсказку о новом профиле MAX
    const sentBodies: string[] = [];
    const hintClient = new MaxBotApiClient({
      fetchImpl: (_url, init) => {
        sentBodies.push(init.body ?? '');
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-hint-${String(sentBodies.length)}` } } })),
        });
      },
    });
    const cipher = createChannelInlineCipher(ring);
    const hintService = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...MATERIAL, connectionId },
      client: hintClient,
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions: createPgUiActionStore(fixture.runtime),
      inboxRepo: new MaxInboxRepository(cipher),
      builderStore: createIntakeBuilderStore(fixture.runtime, cipher),
      admitProof: (c, inp) => ProofAdmissionService.admitForEvent(c, inp).then((r) => ({
        admission: r.admission,
        admissionRecordId: r.admissionRecordId ?? randomUUID(),
      })),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({ endpointId: cont.endpointId, bindingId: cont.bindingId, bindingVersion: 2, crossChannelMode: 'ALLOWED' }),
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: async (pool, inp) => {
          const r = await confirmNumberPrompt(pool, { ...promptPorts, revocationJournal: journal }, inp);
          return {
            promptId: r.promptId,
            state: r.state,
            replaced: 'replaced' in r ? r.replaced : false,
            replayed: r.replayed,
            ...('maxNewProfileHint' in r ? { maxNewProfileHint: r.maxNewProfileHint } : {}),
          };
        },
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-HINT-1' }),
      },
    });
    const hintScreen = await hintService.handleNumberPromptContact({
      context: ctx,
      chatAddress: subject,
      promptId,
      proof: oldProof,
      idempotencyKey: confirmKey,
    });
    expect(hintScreen.kind).toBe('NUMBER_PROMPT');
    expect(hintScreen.title).toContain('Профиль MAX привязан к прежнему номеру');
    expect(sentBodies.at(-1)).toContain('Профиль MAX привязан к прежнему номеру');
    expect(sentBodies.at(-1)).toContain('нового аккаунта MAX');
  });

  it('закрывает channel_inbox только после успеха действия и разделяет subject vs chatAddress в UI-токенах', async () => {
    const cipher = createChannelInlineCipher(ring);
    const inboxRepo = new MaxInboxRepository(cipher);
    const client = new MaxBotApiClient({
      fetchImpl: () => Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: 'm-deferred-1' } } })),
      }),
    });

    let shouldFail = true;
    const service = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...MATERIAL, connectionId },
      client,
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions: createPgUiActionStore(fixture.runtime),
      inboxRepo,
      builderStore: createIntakeBuilderStore(fixture.runtime, cipher),
      admitProof: (c, inp) => ProofAdmissionService.admitForEvent(c, inp).then((r) => ({
        admission: r.admission,
        admissionRecordId: r.admissionRecordId ?? randomUUID(),
      })),
      identity: {
        resolveLinkByToken: () => {
          if (shouldFail) { return Promise.reject(new Error('domain_step_failed')); }
          return Promise.resolve({ linkId: randomUUID(), token: 'tok-ok' });
        },
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({ endpointId: 'ep-1', bindingId: null, bindingVersion: null, crossChannelMode: null }),
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: () => Promise.resolve({ promptId: 'p', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-1' }),
      },
    });

    const subject = '9007199254741111';
    const chatAddress = '-7001122334455';
    const extIdFail = `fail-${randomUUID()}`;
    await expect(
      service.handleVerifiedEvent(
        {
          provider: 'MAX',
          connectionId,
          environment: 'SYNTHETIC',
          subject,
          chatAddress,
          externalEventId: extIdFail,
          kind: 'LIFECYCLE',
          receivedAt: new Date().toISOString(),
          payloadSha256: 'c'.repeat(64),
          proof: null,
          textBody: null,
          actionToken: null,
          callbackData: null,
          permissionChange: 'ALLOWED',
          attachments: [],
        },
        {
          updateType: 'bot_started',
          timestampMs: Date.now(),
          startPayload: 'link_tok-fail',
          displayName: null,
          isPrivateChat: true,
          rawContact: null,
          messageTimestampMs: null,
          extractedProof: null,
          proofError: null,
        },
      ),
    ).rejects.toThrow('domain_step_failed');

    const { rows: [stuckRow] } = await fixture.migrator.query<{ state: string }>(
      `SELECT state FROM foundation.channel_inbox WHERE connection_id = $1 AND external_event_id = $2`,
      [connectionId, extIdFail],
    );
    expect(stuckRow?.state).toBe('RECEIVED');

    shouldFail = false;
    const extIdOk = `ok-${randomUUID()}`;
    await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress,
        externalEventId: extIdOk,
        kind: 'MESSAGE',
        receivedAt: new Date().toISOString(),
        payloadSha256: 'd'.repeat(64),
        proof: null,
        textBody: 'привет',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );

    const { rows: [doneRow] } = await fixture.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox WHERE connection_id = $1 AND external_event_id = $2`,
      [connectionId, extIdOk],
    );
    expect(doneRow?.state).toBe('PROCESSED');
    expect(doneRow?.pii_scrubbed_at).not.toBeNull();

    // Все UI-токены выписаны строго на subject (user_id), а не на chatAddress (chat_id)
    const { rows: badTokens } = await fixture.migrator.query(
      `SELECT 1 FROM foundation.channel_ui_actions WHERE connection_id = $1 AND subject = $2`,
      [connectionId, chatAddress],
    );
    expect(badTokens).toHaveLength(0);
    const { rows: goodTokens } = await fixture.migrator.query(
      `SELECT 1 FROM foundation.channel_ui_actions WHERE connection_id = $1 AND subject = $2`,
      [connectionId, subject],
    );
    expect(goodTokens.length).toBeGreaterThan(0);
  });

  it('завершает пост-А1 CROSS_CHANNEL_CONSENT (DECLINED и GIVEN), ограничивает TTL proof в А2 и доводит А3/D80 до домена', async () => {
    const cipher = createChannelInlineCipher(ring);
    const inboxRepo = new MaxInboxRepository(cipher);
    const builderStore = createIntakeBuilderStore(fixture.runtime, cipher);
    const client = new MaxBotApiClient({
      fetchImpl: () => Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-flow-${randomUUID()}` } } })),
      }),
    });

    const consentCalls: { action: 'GIVEN' | 'DECLINED'; hasProof: boolean }[] = [];
    const boundPhoneCalls: string[] = [];
    const dismissedPrompts: string[] = [];
    let submitCalled = 0;
    let fakeNowMs = Date.now();
    const openPrompt: { promptId: string; maskedNumber: string } | null = { promptId: randomUUID(), maskedNumber: '****77' };
    let promptActive = false;
    let crossMode: 'CONSENT_REQUIRED' | 'ALLOWED' | 'LOCAL_ONLY' = 'CONSENT_REQUIRED';

    const baseUiActions = createPgUiActionStore(fixture.runtime);
    let capturedDismissToken = '';
    const service = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...MATERIAL, connectionId },
      client,
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions: {
        ...baseUiActions,
        issue: async (inp) => {
          const out = await baseUiActions.issue(inp);
          if (inp.actionKind === 'REQ_CALLBACK') {
            capturedDismissToken = out.token;
          }
          return out;
        },
      },
      inboxRepo,
      builderStore,
      now: () => new Date(fakeNowMs),
      consentProvider: () => ({ documentVersionId: fixture.consentDocumentVersionId, evidenceRef: randomUUID() }),
      admitProof: (c, inp) => ProofAdmissionService.admitForEvent(c, inp).then((r) => ({
        admission: r.admission,
        admissionRecordId: r.admissionRecordId ?? randomUUID(),
      })),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: (_c, tok) => Promise.resolve(
          tok === 'tok-a3' ? { invitationId: 'inv-a3', ifMatch: 'W/"1"', token: tok } : null,
        ),
        bindPhoneLink: (_c, inp) => {
          boundPhoneCalls.push(inp.invitationId);
          return Promise.resolve({ publicNumber: 'FL-A3-10' });
        },
        evaluateNumberPrompt: () => Promise.resolve(promptActive ? openPrompt : null),
        dismissNumberPrompt: (_p, inp) => {
          promptActive = false;
          dismissedPrompts.push(inp.promptId);
          return Promise.resolve();
        },
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({
          endpointId: 'ep-post-a1',
          bindingId: 'bind-post-a1',
          bindingVersion: 2,
          crossChannelMode: crossMode,
        }),
        changeCrossChannelConsent: (_c, inp) => {
          crossMode = inp.action === 'GIVEN' ? 'ALLOWED' : 'LOCAL_ONLY';
          consentCalls.push({ action: inp.action, hasProof: inp.proof !== undefined });
          return Promise.resolve();
        },
        confirmNumberPrompt: () => Promise.resolve({ promptId: openPrompt.promptId, state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => {
          submitCalled += 1;
          return Promise.resolve({ publicNumber: 'FL-A2-1' });
        },
      },
    });

    const subject = '9007199254741222';
    const ctx: P07ChannelContext = { provider: 'MAX', connectionId, subject, environment: 'SYNTHETIC' };

    // 1. Пост-А1 DECLINED без сохранённого proof вызывает changeCrossChannelConsent('DECLINED')
    const declinedScreen = await service.resolveCrossChannelConsentChoice({
      context: ctx,
      chatAddress: subject,
      action: 'DECLINED',
      trigger: 'CALLBACK',
      idempotencyKey: randomUUID(),
    });
    expect(declinedScreen.kind).toBe('MAIN_MENU');
    expect(consentCalls[0]).toEqual({ action: 'DECLINED', hasProof: false });

    // 2. Пост-А1 GIVEN: просит контакт в одно касание, а затем при получении контакта сразу завершает changeCrossChannelConsent('GIVEN')
    crossMode = 'CONSENT_REQUIRED';
    const askContactScreen = await service.resolveCrossChannelConsentChoice({
      context: ctx,
      chatAddress: subject,
      action: 'GIVEN',
      trigger: 'CALLBACK',
      idempotencyKey: randomUUID(),
    });
    expect(askContactScreen.kind).toBe('CROSS_CHANNEL_CONSENT');

    await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `post-a1-given-${randomUUID()}`,
        kind: 'CONTACT',
        receivedAt: new Date(fakeNowMs).toISOString(),
        payloadSha256: 'e'.repeat(64),
        proof: {
          method: 'MAX_BOT_CONTACT',
          numberE164: '+79004445566',
          issuedAt: new Date(fakeNowMs - 1000).toISOString(),
          senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: true },
          platformExpiresAt: null,
        },
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: fakeNowMs,
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: fakeNowMs,
        extractedProof: null,
        proofError: null,
      },
    );
    expect(consentCalls[1]).toEqual({ action: 'GIVEN', hasProof: true });

    // 3. А3 (phone_tok-a3 -> bindPhoneLink)
    await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `a3-start-${randomUUID()}`,
        kind: 'LIFECYCLE',
        receivedAt: new Date(fakeNowMs).toISOString(),
        payloadSha256: 'f'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: 'ALLOWED',
        attachments: [],
      },
      {
        updateType: 'bot_started',
        timestampMs: fakeNowMs,
        startPayload: 'phone_tok-a3',
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    );
    await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `a3-contact-${randomUUID()}`,
        kind: 'CONTACT',
        receivedAt: new Date(fakeNowMs).toISOString(),
        payloadSha256: '1'.repeat(64),
        proof: {
          method: 'MAX_BOT_CONTACT',
          numberE164: '+79004445566',
          issuedAt: new Date(fakeNowMs - 1000).toISOString(),
          senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: true },
          platformExpiresAt: null,
        },
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: fakeNowMs,
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: fakeNowMs,
        extractedProof: null,
        proofError: null,
      },
    );
    expect(boundPhoneCalls).toEqual(['inv-a3']);

    // 4. D80: открытый промпт показывается на сообщении и закрывается через D80_DISMISS
    promptActive = true;
    const d80Res = await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `d80-msg-${randomUUID()}`,
        kind: 'MESSAGE',
        receivedAt: new Date(fakeNowMs).toISOString(),
        payloadSha256: '2'.repeat(64),
        proof: null,
        textBody: 'статус',
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: fakeNowMs,
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: fakeNowMs,
        extractedProof: null,
        proofError: null,
      },
    );
    expect(d80Res.screenKind).toBe('NUMBER_PROMPT');
    expect(capturedDismissToken.length).toBeGreaterThanOrEqual(16);

    await service.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject,
        chatAddress: subject,
        externalEventId: `d80-dismiss-${randomUUID()}`,
        kind: 'CALLBACK',
        receivedAt: new Date(fakeNowMs).toISOString(),
        payloadSha256: '3'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: `cb-d80-${randomUUID()}`,
        callbackData: capturedDismissToken,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_callback',
        timestampMs: fakeNowMs,
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    );
    expect(dismissedPrompts).toEqual([openPrompt.promptId]);

    // 5. А2 просроченный proof (validUntil <= now) принудительно затирается и не пускает в submitRequest
    const expiredProof = makeProof(ctx, '+79004445566', {
      issuedAt: new Date(fakeNowMs - 1_000_000),
      validUntil: new Date(fakeNowMs - 10_000),
    });
    const draftState = createIntakeBuilderDraftState({ connectionId, subject, proof: expiredProof });
    const ver = await builderStore.save(draftState);
    const loadedDraft = await builderStore.load(connectionId, subject);
    expect(loadedDraft?.stateVersion).toBe(ver);
    if (!loadedDraft) { throw new Error('expected loadedDraft'); }

    fakeNowMs += 1000;
    const staleSubmitScreen = await service.submitIntakeBuilder({
      context: ctx,
      chatAddress: subject,
      persisted: loadedDraft,
      trigger: 'CALLBACK',
      idempotencyKey: randomUUID(),
    });
    expect(staleSubmitScreen.kind).toBe('MAIN_MENU');
    expect(submitCalled).toBe(0);
    expect(await builderStore.load(connectionId, subject)).toBeNull();
  });

  it('forceLocalOnly автоматически переводит CONSENT_REQUIRED -> LOCAL_ONLY, stale CROSS_CHANNEL_CONSENT восстанавливается с scrub, saveBuilderState ограничивает TTL <= 15m, а flushMediaBatch уважает AWAIT_CROSS_CONSENT и pendingFlow', async () => {
    const keySlots = createMemoryKeySlots('SYNTHETIC');
    const journal = createTestRevocationJournal();
    const gate = await initReadyGate(fixture, journal);
    const cipher = createChannelInlineCipher(ring);
    const inboxRepo = new MaxInboxRepository(cipher);
    const builderStore = createIntakeBuilderStore(fixture.runtime, cipher);

    const sentPayloads: string[] = [];
    const makeBotClient = () => new MaxBotApiClient({
      rateLimiter: new MaxRateLimiter({ globalRps: 1000, dialogRps: 1000 }),
      fetchImpl: (_url, init) => {
        sentPayloads.push(init.body ?? '');
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ success: true, message: { body: { mid: `m-reg-${String(sentPayloads.length)}` } } })),
        });
      },
    });

    // (a) forceLocalOnly: true автоматически вызывает DECLINED (CONSENT_REQUIRED -> LOCAL_ONLY) без экрана CROSS_CHANNEL_CONSENT
    const localSubject = '9007199254741301';
    const localService = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...MATERIAL, connectionId, forceLocalOnly: true },
      config: { forceLocalOnly: true },
      client: makeBotClient(),
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions: createPgUiActionStore(fixture.runtime),
      inboxRepo,
      builderStore,
      admitProof: (c, inp) => ProofAdmissionService.admitForEvent(c, inp).then((r) => ({
        admission: r.admission,
        admissionRecordId: r.admissionRecordId ?? randomUUID(),
      })),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: async (c, inp) => {
          if (!inp.proof) {
            return { endpointId: null, bindingId: null, bindingVersion: null, crossChannelMode: null };
          }
          const r = await continueHistory(
            c,
            { ring, keySlots, revocationGate: gate, activityPolicy: () => DEFAULT_ACTIVITY_POLICY },
            { claim: { context: inp.context, proof: inp.proof }, key: `cont-local-${randomUUID()}` },
          );
          return {
            endpointId: r.endpointId,
            bindingId: r.bindingId,
            bindingVersion: r.result.bindingVersion,
            crossChannelMode: 'CONSENT_REQUIRED',
          };
        },
        changeCrossChannelConsent: async (c, inp) => {
          if (inp.action === 'DECLINED') {
            await changeCrossChannelConsent(
              c,
              { ring, revocationJournal: journal, revocationGate: gate },
              {
                action: 'DECLINED',
                context: inp.context,
                expectedBindingVersion: inp.expectedBindingVersion,
                evidenceRef: randomUUID(),
                key: inp.idempotencyKey,
              },
            );
          }
        },
        confirmNumberPrompt: () => Promise.resolve({ promptId: '', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-LOC-1' }),
      },
    });

    const localContactRes = await localService.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject: localSubject,
        chatAddress: localSubject,
        externalEventId: `local-contact-${randomUUID()}`,
        kind: 'CONTACT',
        receivedAt: new Date().toISOString(),
        payloadSha256: '1'.repeat(64),
        proof: {
          method: 'MAX_BOT_CONTACT',
          numberE164: '+79003010101',
          issuedAt: new Date(Date.now() - 1000).toISOString(),
          senderLink: { kind: 'MAX_BOT_HMAC', hmacVerified: true },
          platformExpiresAt: null,
        },
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now() - 1000,
        startPayload: null,
        displayName: 'Локальный',
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now() - 1000,
        extractedProof: null,
        proofError: null,
      },
    );
    expect(localContactRes.screenKind).toBe('INTAKE_BUILDER');

    const { rows: [localBinding] } = await fixture.migrator.query<{
      cross_channel_mode: string;
      binding_version: number;
    }>(
      `SELECT eb.cross_channel_mode, eb.binding_version
         FROM foundation.endpoint_bindings eb
         JOIN foundation.channel_endpoints ce ON ce.id = eb.endpoint_id
        WHERE ce.connection_id = $1::uuid AND ce.subject = $2 AND eb.state = 'ACTIVE'`,
      [connectionId, localSubject],
    );
    expect(localBinding).toEqual({ cross_channel_mode: 'LOCAL_ONLY', binding_version: 2 });

    // (b) CROSS_CHANNEL_CONSENT (GIVEN) с просроченным pendingProof / CHANNEL_PROOF_STALE:
    // спокойно восстанавливается: scrub AWAIT_CROSS_CONSENT, повторный request_contact, channel_inbox scrubbed
    const staleSubject = '9007199254741302';
    const staleCtx: P07ChannelContext = { provider: 'MAX', connectionId, subject: staleSubject, environment: 'SYNTHETIC' };
    const staleProof = makeProof(staleCtx, '+79003020202');
    await fixture.asRuntime((client) =>
      inboxRepo.saveAwaitCrossConsentState(client, {
        connectionId,
        subject: staleSubject,
        payload: {
          pendingProof: staleProof,
          nextIntent: 'INTAKE_BUILDER',
          expectedBindingVersion: 1,
        },
      }),
    );

    const uiActions = createPgUiActionStore(fixture.runtime);
    const { token: staleGivenTok } = await uiActions.issue({
      connectionId,
      subject: staleSubject,
      actionKind: 'A2_STEP',
      targetRef: 'CONSENT_GIVEN',
      singleUse: true,
    });
    const staleService = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...MATERIAL, connectionId },
      client: makeBotClient(),
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions,
      inboxRepo,
      builderStore,
      admitProof: (c, inp) => ProofAdmissionService.admitForEvent(c, inp).then((r) => ({
        admission: r.admission,
        admissionRecordId: r.admissionRecordId ?? randomUUID(),
      })),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({ endpointId: null, bindingId: null, bindingVersion: 1, crossChannelMode: 'CONSENT_REQUIRED' }),
        changeCrossChannelConsent: () => Promise.reject(new RequestFailure('CHANNEL_PROOF_STALE')),
        confirmNumberPrompt: () => Promise.resolve({ promptId: '', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-STALE-1' }),
      },
    });
    const staleCbExtId = `cb-stale-consent-${randomUUID()}`;
    const staleRecoveryRes = await staleService.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject: staleSubject,
        chatAddress: staleSubject,
        externalEventId: staleCbExtId,
        kind: 'CALLBACK',
        receivedAt: new Date().toISOString(),
        payloadSha256: '2'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: staleCbExtId,
        callbackData: staleGivenTok,
        permissionChange: null,
        attachments: [],
      },
      {
        updateType: 'message_callback',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    );
    expect(staleRecoveryRes.screenKind).toBe('CROSS_CHANNEL_CONSENT');
    expect(sentPayloads.at(-1)).toContain('"type":"request_contact"');
    const awaitAfterStale = await fixture.asRuntime((client) =>
      inboxRepo.loadAwaitCrossConsentState(client, { connectionId, subject: staleSubject }),
    );
    expect(awaitAfterStale).toBeNull();
    const { rows: [staleInboxRow] } = await fixture.migrator.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND external_event_id = $2`,
      [connectionId, staleCbExtId],
    );
    expect(staleInboxRow?.state).toBe('PROCESSED');
    expect(staleInboxRow?.pii_scrubbed_at).not.toBeNull();

    // (c) MAX-P0-3: saveBuilderState жёстко ограничивает expires_at <= now + 15m даже при validUntil = +1h
    const clampSubject = '9007199254741303';
    const clampCtx: P07ChannelContext = { provider: 'MAX', connectionId, subject: clampSubject, environment: 'SYNTHETIC' };
    const fixedNowMs = Date.now();
    const oneHourFutureIso = new Date(fixedNowMs + 60 * 60 * 1000).toISOString();
    const longProof = makeProof(clampCtx, '+79003030303', {
      issuedAt: new Date(fixedNowMs - 1000),
      validUntil: new Date(fixedNowMs + 60 * 60 * 1000),
    });
    await fixture.asRuntime((client) =>
      inboxRepo.saveAwaitCrossConsentState(client, {
        connectionId,
        subject: clampSubject,
        payload: {
          pendingProof: longProof,
          nextIntent: 'INTAKE_BUILDER',
          expectedBindingVersion: 1,
        },
        now: new Date(fixedNowMs),
      }),
    );
    const clampService = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...MATERIAL, connectionId },
      client: makeBotClient(),
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions: createPgUiActionStore(fixture.runtime),
      inboxRepo,
      builderStore,
      now: () => new Date(fixedNowMs),
      admitProof: (c, inp) => ProofAdmissionService.admitForEvent(c, inp).then((r) => ({
        admission: r.admission,
        admissionRecordId: r.admissionRecordId ?? randomUUID(),
      })),
      identity: {
        resolveLinkByToken: () => Promise.resolve(null),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({
          endpointId: null,
          bindingId: randomUUID(),
          bindingVersion: 1,
          crossChannelMode: 'CONSENT_REQUIRED',
        }),
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: () => Promise.resolve({ promptId: '', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-CLAMP-1' }),
      },
    });
    const clampScreen = await clampService.resolveCrossChannelConsentChoice({
      context: clampCtx,
      chatAddress: clampSubject,
      action: 'GIVEN',
      trigger: 'CALLBACK',
      idempotencyKey: randomUUID(),
    });
    expect(clampScreen.kind).toBe('INTAKE_BUILDER');
    const { rows: [clampedRow] } = await fixture.migrator.query<{ expires_at: Date }>(
      `SELECT expires_at FROM foundation.channel_intake_builder_states
        WHERE connection_id = $1::uuid AND subject = $2 AND submitted_at IS NULL`,
      [connectionId, clampSubject],
    );
    expect(clampedRow).toBeDefined();
    expect(clampedRow?.expires_at.getTime()).toBeLessThanOrEqual(fixedNowMs + MAX_A2_PROOF_TTL_MS);
    expect(clampedRow?.expires_at.getTime()).toBeLessThan(Date.parse(oneHourFutureIso));

    // (d) flushMediaBatch: не открывает 04c (openDraft NOT called) при AWAIT_CROSS_CONSENT и сохраняет pendingFlow (A1_CLAIM) при случайном фото
    let openDraftCalls = 0;
    const mediaService = new MaxConversationService({
      pool: fixture.runtime,
      material: { ...MATERIAL, connectionId },
      config: { coalesceMs: 10 },
      client: makeBotClient(),
      cardStore: createPgLivingCardStateStore(fixture.runtime),
      uiActions: createPgUiActionStore(fixture.runtime),
      inboxRepo,
      builderStore,
      admitProof: (c, inp) => ProofAdmissionService.admitForEvent(c, inp).then((r) => ({
        admission: r.admission,
        admissionRecordId: r.admissionRecordId ?? randomUUID(),
      })),
      attachments: {
        openDraft: () => {
          openDraftCalls += 1;
          return Promise.resolve({ draftId: randomUUID() });
        },
        uploadPhoto: () => Promise.resolve({ intentId: randomUUID(), published: true, rejected: false }),
      },
      identity: {
        resolveLinkByToken: (_c, tok) => Promise.resolve(
          tok === 'tok-a1-media-guard' ? { linkId: randomUUID(), token: tok } : null,
        ),
        resolvePhoneLinkByToken: () => Promise.resolve(null),
        claimLink: () => Promise.resolve(),
        continueHistory: () => Promise.resolve({ endpointId: null, bindingId: null, bindingVersion: null, crossChannelMode: null }),
        changeCrossChannelConsent: () => Promise.resolve(),
        confirmNumberPrompt: () => Promise.resolve({ promptId: '', state: 'CONFIRMED', replaced: false, replayed: false }),
        submitRequest: () => Promise.resolve({ publicNumber: 'FL-MEDIA-1' }),
      },
    });

    // d.1: активен AWAIT_CROSS_CONSENT -> фото отклоняется без вызова openDraft
    const mediaAwaitSubject = '9007199254741304';
    const mediaAwaitCtx: P07ChannelContext = { provider: 'MAX', connectionId, subject: mediaAwaitSubject, environment: 'SYNTHETIC' };
    await fixture.asRuntime((client) =>
      inboxRepo.saveAwaitCrossConsentState(client, {
        connectionId,
        subject: mediaAwaitSubject,
        payload: {
          pendingProof: makeProof(mediaAwaitCtx, '+79003040404'),
          nextIntent: 'INTAKE_BUILDER',
          expectedBindingVersion: 1,
        },
      }),
    );
    const mediaAwaitExtId = `media-await-${randomUUID()}`;
    await mediaService.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject: mediaAwaitSubject,
        chatAddress: mediaAwaitSubject,
        externalEventId: mediaAwaitExtId,
        kind: 'MESSAGE',
        receivedAt: new Date().toISOString(),
        payloadSha256: '4'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [{ fileId: 'https://cdn.max.ru/synthetic-photo-1.jpg', declaredMime: 'image/jpeg', declaredSizeBytes: 1024 }],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    await mediaService.whenIdle();
    expect(openDraftCalls).toBe(0);
    expect(sentPayloads.at(-1)).toContain('Общая история заявок FixLevelUp');

    // d.2: активен pendingFlow (A1_CLAIM) -> случайное фото до контакта не затирает pendingFlow и не вызывает openDraft
    const mediaA1Subject = '9007199254741305';
    await mediaService.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject: mediaA1Subject,
        chatAddress: mediaA1Subject,
        externalEventId: `a1-media-start-${randomUUID()}`,
        kind: 'LIFECYCLE',
        receivedAt: new Date().toISOString(),
        payloadSha256: '5'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: 'ALLOWED',
        attachments: [],
      },
      {
        updateType: 'bot_started',
        timestampMs: Date.now(),
        startPayload: 'link_tok-a1-media-guard',
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: null,
        extractedProof: null,
        proofError: null,
      },
    );
    await mediaService.handleVerifiedEvent(
      {
        provider: 'MAX',
        connectionId,
        environment: 'SYNTHETIC',
        subject: mediaA1Subject,
        chatAddress: mediaA1Subject,
        externalEventId: `a1-stray-photo-${randomUUID()}`,
        kind: 'MESSAGE',
        receivedAt: new Date().toISOString(),
        payloadSha256: '6'.repeat(64),
        proof: null,
        textBody: null,
        actionToken: null,
        callbackData: null,
        permissionChange: null,
        attachments: [{ fileId: 'https://cdn.max.ru/synthetic-photo-2.jpg', declaredMime: 'image/jpeg', declaredSizeBytes: 1024 }],
      },
      {
        updateType: 'message_created',
        timestampMs: Date.now(),
        startPayload: null,
        displayName: null,
        isPrivateChat: true,
        rawContact: null,
        messageTimestampMs: Date.now(),
        extractedProof: null,
        proofError: null,
      },
    );
    await mediaService.whenIdle();
    expect(openDraftCalls).toBe(0);
    const preservedA1 = await builderStore.load(connectionId, mediaA1Subject);
    expect(preservedA1?.pendingFlow?.kind).toBe('A1_CLAIM');
    expect(preservedA1?.pendingFlow?.token).toBe('tok-a1-media-guard');

    // (e) scrubExpiredBuilderState затирает просроченную запись AWAIT_CROSS_CONSENT (ciphertext IS NULL)
    const expiredAwaitSubject = '9007199254741306';
    const expiredAwaitCtx: P07ChannelContext = {
      provider: 'MAX',
      connectionId,
      subject: expiredAwaitSubject,
      environment: 'SYNTHETIC',
    };
    const expiredAtMs = Date.now() - 60_000;
    const savedExpired = await fixture.asRuntime((client) =>
      inboxRepo.saveAwaitCrossConsentState(client, {
        connectionId,
        subject: expiredAwaitSubject,
        payload: {
          pendingProof: makeProof(expiredAwaitCtx, '+79003050505', {
            issuedAt: new Date(expiredAtMs - 120_000),
            validUntil: new Date(expiredAtMs),
          }),
          nextIntent: 'INTAKE_BUILDER',
          expectedBindingVersion: 1,
        },
        now: new Date(expiredAtMs - 60_000),
      }),
    );
    const scrubbedExpired = await fixture.asRuntime((client) =>
      inboxRepo.scrubExpiredBuilderState(client, {
        connectionId,
        subject: expiredAwaitSubject,
        now: new Date(expiredAtMs + 10_000),
      }),
    );
    expect(scrubbedExpired).toBe(true);
    const reloadedExpired = await fixture.asRuntime((client) =>
      inboxRepo.loadAwaitCrossConsentState(client, {
        connectionId,
        subject: expiredAwaitSubject,
        now: new Date(expiredAtMs - 30_000),
      }),
    );
    expect(reloadedExpired).toBeNull();
    const { rows: [scrubbedRow] } = await fixture.migrator.query<{ ciphertext: Buffer | null }>(
      'SELECT ciphertext FROM foundation.channel_intake_builder_states WHERE id = $1::uuid',
      [savedExpired.stateId],
    );
    expect(scrubbedRow?.ciphertext).toBeNull();

    // (f) scrubExpiredBuilderState также затирает просроченный черновик А2 (step_code = CARD_1_APPLIANCE)
    const expiredDraftSubject = '9007199254741307';
    const expiredDraftCtx: P07ChannelContext = {
      provider: 'MAX',
      connectionId,
      subject: expiredDraftSubject,
      environment: 'SYNTHETIC',
    };
    const expiredDraftState = createIntakeBuilderDraftState({
      connectionId,
      subject: expiredDraftSubject,
      proof: makeProof(expiredDraftCtx, '+79003050506', {
        issuedAt: new Date(expiredAtMs - 120_000),
        validUntil: new Date(expiredAtMs),
      }),
    });
    await builderStore.save(expiredDraftState, { expiresAt: new Date(expiredAtMs).toISOString() });
    const scrubbedDraft = await fixture.asRuntime((client) =>
      inboxRepo.scrubExpiredBuilderState(client, {
        connectionId,
        subject: expiredDraftSubject,
        now: new Date(expiredAtMs + 10_000),
      }),
    );
    expect(scrubbedDraft).toBe(true);
    const { rows: [scrubbedDraftRow] } = await fixture.migrator.query<{
      ciphertext: Buffer | null;
      submitted_at: Date | null;
    }>(
      `SELECT ciphertext, submitted_at
         FROM foundation.channel_intake_builder_states
        WHERE connection_id = $1::uuid AND subject = $2::varchar`,
      [connectionId, expiredDraftSubject],
    );
    expect(scrubbedDraftRow?.ciphertext).toBeNull();
    expect(scrubbedDraftRow?.submitted_at).not.toBeNull();
  });
});
