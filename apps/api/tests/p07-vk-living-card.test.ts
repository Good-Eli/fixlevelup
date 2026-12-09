/**
 * P07-VK · приёмочный тест «Живого пульта» (Single Living Card):
 *   - `vk.format.ts` поверх `renderVkFormattedText` (UTF-16 `offset`/`length` с
 *     суррогатными парами эмодзи, чистая деградация `code` без backticks);
 *   - `Anchor-Down Reissue` (`D110`: `EDIT` на `message_event`, `REISSUE_WITH_CLEANUP`
 *     с кэшем текста/`format_data` для `clearInlineKeyboard` на `message_new`,
 *     24ч окно `23h50m` и VK коды `909`/`15`, детерминированный `random_id`);
 *   - лимиты клавиатуры VK (`6` рядов, `10` кнопок, `5` в ряду, `row.some(isOpenLinkOrApp) => row.length <= 2`,
 *     `label <= 40`, `payload <= 255` B, макс. 1 `primary`, `negative` только по флагу,
 *     без `color` на `open_link`/`open_app`, сетка `2 × 3` + навигация `E4`);
 *   - эталонные экраны режима `D105` (`D105_NOTICE`, `HELP`, `MAINTENANCE_STUB` со ссылкой
 *     `${webPublicOrigin}/channels`, без направления в замороженный Telegram);
 *   - мягкое самовосстановление (`STALE_ACTION_TOAST` «Экран обновлён» и `CONFLICT` в `Tx 2`).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  STALE_ACTION_TOAST,
  createPgUiActionStore,
  livingCardLayoutViolations,
} from '../src/channels/shared/living-card-runner.js';
import { VK_CAPABILITIES, type LivingCardScreen } from '../src/channels/shared/ports.js';
import { bold, code, italic, link, plain } from '../src/channels/shared/typography.js';
import {
  VkBotApiClient,
  VkInboxRepository,
  VkLivingCardRenderer,
  VkLivingCardService,
  buildVkD105NoticeScreen,
  buildVkE4VisibilityGridKeyboard,
  buildVkHelpScreen,
  buildVkMaintenanceStubScreen,
  decodeVkCallbackEnvelope,
  formatVkMessage,
  validateVkInlineKeyboard,
  type VkConnectionConfig,
  type VkFormatData,
  type VkInlineKeyboard,
} from '../src/channels/vk/index.js';
import { createChannelInlineCipher } from '../src/channels/shared/inline-cipher.js';
import { SafeLogger } from '../src/runtime/safe-logger.js';
import { createTestKeyring, seedChannelConnection } from './p07-04-test-helpers.js';
import { p07DatabaseIntegration, startP07Database } from './p07-fixture.js';
import type { P07Fixture } from './p07-fixture.js';

const WEB_ORIGIN = 'https://fixlevelup.example';
const MINIAPP_ORIGIN = 'https://app.fixlevelup.example';
const SYNTHETIC_WEBHOOK_SECRET = 'synthetic-vk-living-card-secret';
const SYNTHETIC_ACCESS_TOKEN = 'synthetic-vk-living-card-token';
const GROUP_ID = '333444555';

describe('P07-VK · vk.format.ts (UTF-16 format_data) и валидатор клавиатуры', () => {
  it('считает UTF-16 offset/length с суррогатными парами эмодзи и деградирует code без обратных кавычек', () => {
    const emoji = '🛠'; // 2 UTF-16 code units, 1 Unicode code point
    expect(emoji.length).toBe(2);

    const rendered = formatVkMessage([
      plain(`${emoji} `),
      bold('Заявка #42'),
      plain(' · код '),
      code('FL-2026'),
      plain(' · '),
      italic('принята'),
      plain(' '),
      link('Открыть', `${WEB_ORIGIN}/channels`),
    ]);

    expect(rendered.message).toBe('🛠 Заявка #42 · код FL-2026 · принята Открыть');
    expect(rendered.message).not.toContain('`');
    expect(rendered.formatData).toBeDefined();

    const parsed = JSON.parse(rendered.formatData ?? '{}') as VkFormatData;
    expect(parsed.version).toBe(1);
    expect(parsed.items).toEqual([
      { type: 'bold', offset: 3, length: 10 },
      { type: 'italic', offset: 30, length: 7 },
      { type: 'url', offset: 38, length: 7, url: `${WEB_ORIGIN}/channels` },
    ]);
    for (const item of parsed.items) {
      expect(rendered.message.slice(item.offset, item.offset + item.length)).toBeTruthy();
    }
  });

  it('объявляет VK_CAPABILITIES.supportsCopyButton = false и проверяет все лимиты клавиатуры', () => {
    expect(VK_CAPABILITIES.supportsCopyButton).toBe(false);
    expect(VK_CAPABILITIES.maxRows).toBe(6);
    expect(VK_CAPABILITIES.maxTotalButtons).toBe(10);
    expect(VK_CAPABILITIES.maxButtonsPerRow).toBe(5);
    expect(VK_CAPABILITIES.maxCallbackDataBytes).toBe(255);

    const renderer = new VkLivingCardRenderer();
    const baseScreen: LivingCardScreen = buildVkD105NoticeScreen({
      stateVersion: 1,
      webPublicOrigin: WEB_ORIGIN,
      helpToken: 'help-token-1234567890',
    });
    const out = renderer.renderCard(baseScreen, VK_CAPABILITIES, null, new Date('2026-12-06T12:00:00.000Z'));
    const payload = out.payload as { parsedKeyboard: VkInlineKeyboard };
    expect(payload.parsedKeyboard.buttons[0]?.[0]).not.toHaveProperty('color');

    // Сетка 2x3 + навигация Е4 укладывается в лимиты
    const e4 = buildVkE4VisibilityGridKeyboard({
      toggles: [
        { label: 'Адрес: виден', payload: '{"v":1,"a":"E4","t":"t1"}' },
        { label: 'Контакты: скрыты', payload: '{"v":1,"a":"E4","t":"t2"}' },
        { label: 'Фото: видны', payload: '{"v":1,"a":"E4","t":"t3"}' },
        { label: 'Сообщения: видны', payload: '{"v":1,"a":"E4","t":"t4"}' },
        { label: 'Управление: нет', payload: '{"v":1,"a":"E4","t":"t5"}' },
        { label: 'Уведомления: да', payload: '{"v":1,"a":"E4","t":"t6"}' },
      ],
      backPayload: '{"v":1,"a":"BACK","t":"tb"}',
      donePayload: '{"v":1,"a":"DONE","t":"td"}',
    });
    expect(e4.buttons).toHaveLength(4);
    expect(validateVkInlineKeyboard(e4)).toEqual([]);

    // Нарушения: >2 кнопок в ряду с open_link / open_app, color на open_link, >1 primary, negative без разрешения
    const invalid: VkInlineKeyboard = {
      inline: true,
      buttons: [
        [
          { action: { type: 'open_link', label: 'Ссылка', link: `${WEB_ORIGIN}/channels` }, color: 'primary' } as never,
          { action: { type: 'callback', label: 'A', payload: '{"t":"1"}' }, color: 'primary' },
          { action: { type: 'callback', label: 'B', payload: '{"t":"2"}' }, color: 'primary' },
        ],
        [
          { action: { type: 'callback', label: 'Удалить', payload: '{"t":"3"}' }, color: 'negative' },
          { action: { type: 'callback', label: 'Слишком длинный текст кнопки свыше сорока символов тут', payload: 'x'.repeat(256) }, color: 'secondary' },
        ],
      ],
    };
    const violations = validateVkInlineKeyboard(invalid);
    expect(violations).toContain('LINK_OR_APP_ROW_TOO_WIDE');
    expect(violations).toContain('LINK_OR_APP_HAS_COLOR');
    expect(violations).toContain('TOO_MANY_PRIMARY_BUTTONS');
    expect(violations).toContain('NEGATIVE_NOT_ALLOWED');
    expect(violations).toContain('LABEL_EMPTY_OR_TOO_LONG');
    expect(violations).toContain('PAYLOAD_TOO_LONG');

    // livingCardLayoutViolations допускает /vk/files
    const filesScreen: LivingCardScreen = {
      kind: 'REQUEST_DETAIL',
      title: 'Фото заявки',
      summaryRows: [],
      sections: [],
      buttons: [[{
        kind: 'MINI_APP_FILES',
        label: 'Открыть фото',
        sheetUrl: `${MINIAPP_ORIGIN}/vk/files#ui=tok-1234567890123456&c=${randomUUID()}`,
      }]],
      stateVersion: 1,
    };
    expect(livingCardLayoutViolations(filesScreen, VK_CAPABILITIES)).toEqual([]);
  });

  it('строит эталонные экраны D105_NOTICE, HELP и MAINTENANCE_STUB со ссылкой /channels без Telegram', () => {
    // Значения токенов намеренно описательные и без цифр: это фикстуры, а не
    // секреты, и сканер секретов (`infra/ci/secrets.mjs`, gitleaks
    // `generic-api-key`) иначе помечает их в дереве. Дерево исправить можно
    // только правкой файла — для рабочего дерева допускается единственное
    // исключение `APPROVED_EXCEPTION` (`secrets.mjs:245`).
    const notice = buildVkD105NoticeScreen({ stateVersion: 1, webPublicOrigin: WEB_ORIGIN, helpToken: 'help-action-token-fixture' });
    const help = buildVkHelpScreen({ stateVersion: 2, webPublicOrigin: WEB_ORIGIN, mainToken: 'main-action-token-fixture' });
    const maint = buildVkMaintenanceStubScreen({ stateVersion: 3, webPublicOrigin: WEB_ORIGIN, pingToken: 'ping-action-token-fixture' });

    for (const screen of [notice, help, maint]) {
      expect(livingCardLayoutViolations(screen, VK_CAPABILITIES)).toEqual([]);
      const linkBtn = screen.buttons.flat().find((b) => b.kind === 'OPEN_LINK');
      expect(linkBtn).toBeDefined();
      if (linkBtn?.kind === 'OPEN_LINK') {
        expect(linkBtn.url).toBe(`${WEB_ORIGIN}/channels`);
      }
      expect(JSON.stringify(screen).toLowerCase()).not.toContain('telegram');
      expect(JSON.stringify(screen)).not.toContain('t.me');
    }
  });
});

p07DatabaseIntegration('P07-VK · LivingCard Anchor-Down Reissue, 24ч окно, 909, кэш и self-healing', () => {
  let fixture: P07Fixture | undefined;
  let connectionId = '';
  const ring = createTestKeyring();

  beforeAll(async () => {
    fixture = await startP07Database();
    connectionId = await seedChannelConnection(fixture, 'VK', 'SYNTHETIC');
  }, 120_000);

  afterAll(async () => {
    await fixture?.close();
  }, 30_000);

  it('выполняет D105_NOTICE (0 endpoint_bindings/channel_proofs), EDIT на message_event, Anchor-Down Reissue на message_new и 909/>24ч, и STALE_ACTION_TOAST', async () => {
    if (!fixture) { throw new Error('fixture not ready'); }
    const pool = fixture.runtime;
    const calls: { method: string; params: Record<string, string> }[] = [];
    let nextMsgId = 100;
    let nextCmid = 10;
    let forceEditError909Once = false;
    let currentTime = new Date('2026-12-06T12:00:00.000Z');

    const client = new VkBotApiClient({
      fetchImpl: (url, init) => {
        const method = url.split('/').pop() ?? '';
        const params = Object.fromEntries(new URLSearchParams(init.body).entries());
        calls.push({ method, params });

        if (method === 'messages.edit' && forceEditError909Once) {
          forceEditError909Once = false;
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({ error: { error_code: 909, error_msg: 'Message cannot be edited' } })),
          });
        }
        if (method === 'messages.send') {
          nextMsgId += 1;
          nextCmid += 1;
          return Promise.resolve({
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({
              response: [{ peer_id: Number(params['peer_ids']), message_id: nextMsgId, conversation_message_id: nextCmid }],
            })),
          });
        }
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ response: 1 })) });
      },
    });

    const config: VkConnectionConfig = {
      connectionId,
      environment: 'SYNTHETIC',
      groupId: GROUP_ID,
      activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
      confirmationToken: 'syn-confirm',
      apiVersion: '5.199',
      accessToken: SYNTHETIC_ACCESS_TOKEN,
      webPublicOrigin: WEB_ORIGIN,
      miniappOrigin: MINIAPP_ORIGIN,
      vkContactProofEnabled: false,
    };

    const service = new VkLivingCardService({
      pool,
      config,
      client,
      uiActions: createPgUiActionStore(pool),
      inboxRepo: new VkInboxRepository(createChannelInlineCipher(ring)),
      logger: new SafeLogger('api'),
      now: () => currentTime,
    });

    const userId = 990101;
    const dispatch = async (bodyObj: unknown, maintenance = false) => {
      const decoded = decodeVkCallbackEnvelope(
        { connectionId, headers: {}, body: Buffer.from(JSON.stringify(bodyObj), 'utf8'), sourceAddress: '127.0.0.1' },
        config,
        currentTime.toISOString(),
      );
      if (decoded.kind !== 'EVENT') { throw new Error('expected event'); }
      return service.handleVerifiedEvent(decoded.event, decoded.metadata, { maintenance });
    };

    // 1. Входящее message_new с ref (попытка А1) в режиме D105 -> SEND D105_NOTICE без создания endpoint_bindings / channel_proofs
    const startRes = await dispatch({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'lc-start-ref-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        message: { date: 1765022400, from_id: userId, peer_id: userId, id: 1, conversation_message_id: 1, text: 'Начать', ref: 'a1-ref-secret' },
      },
    });
    expect(startRes.httpStatus).toBe(200);
    const send1 = calls.at(-1);
    expect(send1?.method).toBe('messages.send');
    expect(send1?.params['peer_ids']).toBe(String(userId));
    expect(send1?.params['format_data']).toContain('"version":1');
    const kb1 = JSON.parse(send1?.params['keyboard'] ?? '{}') as VkInlineKeyboard;
    const helpBtn = kb1.buttons[1]?.[0];
    if (helpBtn?.action.type !== 'callback') { throw new Error('expected callback button'); }
    const helpPayload = JSON.parse(helpBtn.action.payload) as { v: number; a: string; t: string };
    expect(helpPayload.a).toBe('HELP');

    // Проверка отсутствия привязок и доказательств
    const bindingsCnt = await pool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM foundation.endpoint_bindings`);
    const proofsCnt = await pool.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM foundation.channel_proofs`);
    expect(bindingsCnt.rows[0]?.cnt).toBe(0);
    expect(proofsCnt.rows[0]?.cnt).toBe(0);

    // 2. Клик кнопки («Что доступно в ВК», message_event с объектным payload) -> EDIT на месте + show_snackbar
    calls.length = 0;
    const clickHelp = await dispatch({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'lc-click-help-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: userId,
        peer_id: userId,
        event_id: 'vk-cb-ans-1',
        conversation_message_id: 11,
        payload: helpPayload,
      },
    });
    expect(clickHelp.httpStatus).toBe(200);
    expect(calls.map((c) => c.method)).toEqual(['messages.sendMessageEventAnswer', 'messages.edit']);
    expect(calls[1]?.params['conversation_message_id']).toBe('11');
    const kbHelp = JSON.parse(calls[1]?.params['keyboard'] ?? '{}') as VkInlineKeyboard;
    expect(kbHelp.buttons[1]?.[0]).toMatchObject({ color: 'primary' });

    // 3. Новое сообщение клиента (message_new) -> REISSUE_WITH_CLEANUP (снятие старой клавиатуры с сохранением текста + send новой внизу)
    calls.length = 0;
    const msg2 = await dispatch({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'lc-msg-2',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        message: { date: 1765022500, from_id: userId, peer_id: userId, id: 2, conversation_message_id: 2, text: 'А можно заявку?' },
      },
    });
    expect(msg2.httpStatus).toBe(200);
    expect(calls.map((c) => c.method)).toEqual(['messages.edit', 'messages.send']);
    expect(calls[0]?.params['keyboard']).toBe(JSON.stringify({ inline: true, buttons: [] }));
    expect(calls[0]?.params['message']).toContain('FixLevelUp · Справка');
    expect(calls[0]?.params['format_data']).toContain('"version":1');
    expect(calls[1]?.params['conversation_message_id']).toBeUndefined();

    // 4. Клик по старой карточке (старый conversation_message_id) -> мягкое восстановление с STALE_ACTION_TOAST («Экран обновлён»)
    //    и ровно 1 новая запись в channel_ui_actions (placeholder не пишет в БД)
    const uiActionsBeforeStale = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM foundation.channel_ui_actions WHERE connection_id = $1::uuid AND subject = $2::varchar`,
      [connectionId, String(userId)],
    );
    calls.length = 0;
    const staleClick = await dispatch({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'lc-stale-click-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: userId,
        peer_id: userId,
        event_id: 'vk-cb-ans-stale',
        conversation_message_id: 11, // устаревший cmid (активный сейчас 12)
        payload: helpPayload,
      },
    });
    expect(staleClick.httpStatus).toBe(200);
    const uiActionsAfterStale = await pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM foundation.channel_ui_actions WHERE connection_id = $1::uuid AND subject = $2::varchar`,
      [connectionId, String(userId)],
    );
    expect((uiActionsAfterStale.rows[0]?.cnt ?? 0) - (uiActionsBeforeStale.rows[0]?.cnt ?? 0)).toBe(1);
    expect(calls[0]?.method).toBe('messages.sendMessageEventAnswer');
    expect(JSON.parse(calls[0]?.params['event_data'] ?? '{}')).toEqual({
      type: 'show_snackbar',
      text: STALE_ACTION_TOAST,
    });

    // 5. Ошибка 909 на messages.edit -> бесшовный REISSUE_WITH_CLEANUP
    const send2Kb = JSON.parse(calls[1]?.params['keyboard'] ?? '{}') as VkInlineKeyboard;
    const curBtn = send2Kb.buttons[1]?.[0];
    if (curBtn?.action.type !== 'callback') { throw new Error('expected callback'); }
    const curPayload = JSON.parse(curBtn.action.payload) as { v: number; a: string; t: string };

    calls.length = 0;
    forceEditError909Once = true;
    const activeCmidBefore909 = nextCmid;
    const edit909 = await dispatch({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'lc-909-reissue-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: userId,
        peer_id: userId,
        event_id: 'vk-cb-ans-909',
        conversation_message_id: activeCmidBefore909,
        payload: curPayload,
      },
    });
    expect(edit909.httpStatus).toBe(200);
    expect(calls.some((c) => c.method === 'messages.send')).toBe(true);

    // 6. Истечение 24-часового окна (> 23h50m) по АКТИВНОМУ токену -> REISSUE_WITH_CLEANUP
    //    (сначала clearInlineKeyboard -> messages.edit с пустой клавиатурой, затем messages.send)
    const sendAfter909 = calls.find((c) => c.method === 'messages.send');
    const sendAfter909Kb = JSON.parse(sendAfter909?.params['keyboard'] ?? '{}') as VkInlineKeyboard;
    const activeBtnAfter909 = sendAfter909Kb.buttons[1]?.[0];
    if (activeBtnAfter909?.action.type !== 'callback') { throw new Error('expected active callback button after 909'); }
    const activePayload24h = JSON.parse(activeBtnAfter909.action.payload) as { v: number; a: string; t: string };
    const cmidBefore24h = nextCmid;

    currentTime = new Date(currentTime.getTime() + 23 * 60 * 60 * 1000 + 51 * 60 * 1000);
    calls.length = 0;
    const expiredClick = await dispatch({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'lc-expired-window-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: userId,
        peer_id: userId,
        event_id: 'vk-cb-ans-24h',
        conversation_message_id: cmidBefore24h,
        payload: activePayload24h,
      },
    });
    expect(expiredClick.httpStatus).toBe(200);
    expect(calls.map((c) => c.method)).toEqual([
      'messages.sendMessageEventAnswer',
      'messages.edit',
      'messages.send',
    ]);
    expect(JSON.parse(calls[0]?.params['event_data'] ?? '{}')).not.toEqual({
      type: 'show_snackbar',
      text: STALE_ACTION_TOAST,
    });
    expect(calls[1]?.params['conversation_message_id']).toBe(String(cmidBefore24h));
    expect(calls[1]?.params['keyboard']).toBe(JSON.stringify({ inline: true, buttons: [] }));

    // 7. Режим техобслуживания -> MAINTENANCE_STUB и кнопка PING до и после снятия maintenance
    calls.length = 0;
    const maintRes = await dispatch({
      type: 'message_new',
      group_id: Number(GROUP_ID),
      event_id: 'lc-maint-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        message: { date: 1765108800, from_id: userId, peer_id: userId, id: 3, conversation_message_id: 3, text: 'Привет' },
      },
    }, true);
    expect(maintRes.httpStatus).toBe(200);
    const maintSend = calls.find((c) => c.method === 'messages.send');
    expect(maintSend?.params['message']).toContain('Техническое обслуживание');
    expect(maintSend?.params['keyboard']).toContain(`${WEB_ORIGIN}/channels`);

    const maintKb = JSON.parse(maintSend?.params['keyboard'] ?? '{}') as VkInlineKeyboard;
    const pingBtn = maintKb.buttons[1]?.[0];
    if (pingBtn?.action.type !== 'callback') { throw new Error('expected PING callback button'); }
    expect(pingBtn.action.label).toBe('🔄 Проверить доступность');
    const pingPayload1 = JSON.parse(pingBtn.action.payload) as { v: number; a: string; t: string };
    expect(pingPayload1.a).toBe('PING');

    // Клик PING при maintenance = true -> остаётся на MAINTENANCE_STUB с соответствующим тостом
    calls.length = 0;
    const pingStillMaint = await dispatch({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'lc-maint-ping-still-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: userId,
        peer_id: userId,
        event_id: 'vk-cb-ans-maint-1',
        conversation_message_id: nextCmid,
        payload: pingPayload1,
      },
    }, true);
    expect(pingStillMaint.httpStatus).toBe(200);
    expect(calls.map((c) => c.method)).toEqual(['messages.sendMessageEventAnswer', 'messages.edit']);
    expect(JSON.parse(calls[0]?.params['event_data'] ?? '{}')).toEqual({
      type: 'show_snackbar',
      text: 'Обслуживание ещё продолжается — попробуйте чуть позже',
    });
    expect(calls[1]?.params['message']).toContain('Техническое обслуживание');

    const maintKb2 = JSON.parse(calls[1]?.params['keyboard'] ?? '{}') as VkInlineKeyboard;
    const pingBtn2 = maintKb2.buttons[1]?.[0];
    if (pingBtn2?.action.type !== 'callback') { throw new Error('expected refreshed PING button'); }
    const pingPayload2 = JSON.parse(pingBtn2.action.payload) as { v: number; a: string; t: string };

    // Клик PING после выключения maintenance (maintenance = false) -> переход на D105_NOTICE + тост «Канал снова работает»
    calls.length = 0;
    const pingRecovered = await dispatch({
      type: 'message_event',
      group_id: Number(GROUP_ID),
      event_id: 'lc-maint-ping-recovered-1',
      secret: SYNTHETIC_WEBHOOK_SECRET,
      v: '5.199',
      object: {
        user_id: userId,
        peer_id: userId,
        event_id: 'vk-cb-ans-maint-2',
        conversation_message_id: nextCmid,
        payload: pingPayload2,
      },
    }, false);
    expect(pingRecovered.httpStatus).toBe(200);
    expect(calls.map((c) => c.method)).toEqual(['messages.sendMessageEventAnswer', 'messages.edit']);
    expect(JSON.parse(calls[0]?.params['event_data'] ?? '{}')).toEqual({
      type: 'show_snackbar',
      text: 'Канал снова работает',
    });
    expect(calls[1]?.params['message']).not.toContain('Техническое обслуживание');
  });

  it('при реальном Tx 2 CONFLICT (несовпадение state_version) снимает клавиатуру с незафиксированной карточки (clearUncommittedCard) и восстанавливается через resolveStaleActionGracefully', async () => {
    if (!fixture) { throw new Error('fixture not ready'); }
    const pool = fixture.runtime;
    const userId = 990202;
    const calls: { method: string; params: Record<string, string> }[] = [];
    let nextMsgId = 500;
    let nextCmid = 50;
    let bumpVersionDuringNextSend = false;
    const now = new Date('2026-12-06T14:00:00.000Z');

    const client = new VkBotApiClient({
      fetchImpl: async (url, init) => {
        const method = url.split('/').pop() ?? '';
        const params = Object.fromEntries(new URLSearchParams(init.body).entries());
        calls.push({ method, params });

        if (method === 'messages.send') {
          nextMsgId += 1;
          nextCmid += 1;
          if (bumpVersionDuringNextSend) {
            bumpVersionDuringNextSend = false;
            await pool.query(
              `UPDATE foundation.channel_living_cards
                  SET state_version = state_version + 1,
                      platform_msg_id = '60:600'
                WHERE connection_id = $1::uuid AND chat_address = $2::text`,
              [connectionId, String(userId)],
            );
          }
          return {
            ok: true,
            status: 200,
            text: () => Promise.resolve(JSON.stringify({
              response: [{ peer_id: Number(params['peer_ids']), message_id: nextMsgId, conversation_message_id: nextCmid }],
            })),
          };
        }
        return {
          ok: true,
          status: 200,
          text: () => Promise.resolve(JSON.stringify({ response: 1 })),
        };
      },
    });

    const config: VkConnectionConfig = {
      connectionId,
      environment: 'SYNTHETIC',
      groupId: GROUP_ID,
      activeWebhookSecrets: [SYNTHETIC_WEBHOOK_SECRET],
      confirmationToken: 'syn-confirm',
      apiVersion: '5.199',
      accessToken: SYNTHETIC_ACCESS_TOKEN,
      webPublicOrigin: WEB_ORIGIN,
      miniappOrigin: MINIAPP_ORIGIN,
      vkContactProofEnabled: false,
    };

    const service = new VkLivingCardService({
      pool,
      config,
      client,
      uiActions: createPgUiActionStore(pool),
      inboxRepo: new VkInboxRepository(createChannelInlineCipher(ring)),
      logger: new SafeLogger('api'),
      now: () => now,
    });

    const dispatchMessage = async (eventId: string, msgId: number, text: string) => {
      const decoded = decodeVkCallbackEnvelope(
        {
          connectionId,
          headers: {},
          body: Buffer.from(JSON.stringify({
            type: 'message_new',
            group_id: Number(GROUP_ID),
            event_id: eventId,
            secret: SYNTHETIC_WEBHOOK_SECRET,
            v: '5.199',
            object: {
              message: { date: 1765029600, from_id: userId, peer_id: userId, id: msgId, conversation_message_id: msgId, text },
            },
          }), 'utf8'),
          sourceAddress: '127.0.0.1',
        },
        config,
        now.toISOString(),
      );
      if (decoded.kind !== 'EVENT') { throw new Error('expected event'); }
      return service.handleVerifiedEvent(decoded.event, decoded.metadata);
    };

    // 1. Первичная карточка: state_version = 1, platform_msg_id = '51:501'
    const first = await dispatchMessage('lc-tx2-conflict-init', 1, 'Привет');
    expect(first.httpStatus).toBe(200);

    // 2. Второе сообщение: во время messages.send (cmid = 52) конкурентный воркер поднимает state_version -> 2 ('60:600').
    //    Tx 2 видит CONFLICT, снимает клавиатуру с незафиксированной 52 (clearUncommittedCard),
    //    затем resolveStaleActionGracefully перечитывает 60:600, редактирует её и фиксирует state_version = 3.
    calls.length = 0;
    bumpVersionDuringNextSend = true;
    const conflicted = await dispatchMessage('lc-tx2-conflict-race', 2, 'Второе сообщение');
    expect(conflicted).toMatchObject({ httpStatus: 200, body: 'ok', accepted: true });

    expect(calls.map((c) => c.method)).toEqual([
      'messages.edit',
      'messages.send',
      'messages.edit',
      'messages.edit',
    ]);
    // 1) Снятие клавиатуры со старой 51 перед перевыпуском
    expect(calls[0]?.params['conversation_message_id']).toBe('51');
    expect(calls[0]?.params['keyboard']).toBe(JSON.stringify({ inline: true, buttons: [] }));
    // 2) Незафиксированная отправка 52 -> clearUncommittedCard снимает с неё клавиатуру
    expect(calls[2]?.params['conversation_message_id']).toBe('52');
    expect(calls[2]?.params['keyboard']).toBe(JSON.stringify({ inline: true, buttons: [] }));
    // 3) Самовосстановление редактирует актуальную карточку 60
    expect(calls[3]?.params['conversation_message_id']).toBe('60');

    const cardRow = await pool.query<{ platform_msg_id: string; state_version: string }>(
      `SELECT platform_msg_id, state_version::text AS state_version
         FROM foundation.channel_living_cards
        WHERE connection_id = $1::uuid AND chat_address = $2::text`,
      [connectionId, String(userId)],
    );
    expect(cardRow.rows[0]).toEqual({ platform_msg_id: '60:600', state_version: '3' });

    const inboxRow = await pool.query<{ state: string; pii_scrubbed_at: Date | null }>(
      `SELECT state, pii_scrubbed_at
         FROM foundation.channel_inbox
        WHERE connection_id = $1::uuid AND dedupe_key = 'vk:lc-tx2-conflict-race'`,
      [connectionId],
    );
    expect(inboxRow.rows[0]?.state).toBe('PROCESSED');
    expect(inboxRow.rows[0]?.pii_scrubbed_at).not.toBeNull();
  });
});
