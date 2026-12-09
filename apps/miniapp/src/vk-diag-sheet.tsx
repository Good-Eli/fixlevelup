/**
 * P07-VK · диагностический экран `VK-L5` (`Q22`), маршрут `/vk/diag` и `/vk/app`.
 *
 * Назначение: зафиксировать на живых клиентах VK (iOS, Android, Web, `m.vk.ru`)
 * форму ответа `VKWebAppGetPhoneNumber` — имена полей, типы, наличие `sign`,
 * наличие `is_verified` / `isValid`. Без этих фактов `VK_MINIAPP_CONTACT`
 * разблокировать нельзя (`docs/P07-VK-CONTRACT.md` §8.3).
 *
 * Вторая кнопка вызывает `VKWebAppGetClientVersion` — официальный метод моста,
 * дающий реальную версию клиента VK. Он нужен потому, что контракт `VK-L5`
 * требует зафиксировать версии клиентов по платформам, а `window.VKWebApp.version`
 * в вебе отсутствует.
 *
 * Экран НИЧЕГО не отправляет на сервер и не сохраняет: только показывает
 * обезличенное описание, чтобы оператор снял скриншот. Номер и `sign` на экран
 * не попадают — это ПД и материал проверки.
 */
import { useCallback, useState } from 'react';
import {
  describeVkPhoneResult, detectVkTransport, requestVkClientVersion, requestVkPhoneNumber,
  type VkPhoneShape,
} from './vk-bridge.js';

const TITLE = 'Диагностика VK WebAppGetPhoneNumber';
const INTRO = 'Нажмите кнопку и выберите номер в окне VK. Экран покажет только имена полей ответа — сам номер и подпись останутся скрытыми.';

interface DiagState {
  readonly kind: 'IDLE' | 'PENDING' | 'DONE' | 'FAILED' | 'UNSUPPORTED';
  readonly shape?: VkPhoneShape | undefined;
  readonly code?: string | undefined;
  readonly platform?: string | undefined;
  readonly clientVersion?: string | undefined;
}

interface VersionState {
  readonly kind: 'IDLE' | 'PENDING' | 'DONE' | 'FAILED' | 'UNSUPPORTED';
  readonly platform?: string | undefined;
  readonly version?: string | undefined;
  readonly code?: string | undefined;
}

function readPlatformInfo(): { platform: string; clientVersion: string } {
  if (typeof window === 'undefined') { return { platform: 'unknown', clientVersion: 'server' }; }
  const record = window as unknown as Record<string, unknown>;
  const vk = record['VKWebApp'] !== null && typeof record['VKWebApp'] === 'object'
    ? (record['VKWebApp'] as Record<string, unknown>)
    : null;
  // `vk_platform` приходит в launch params; на клиенте доступен из адреса.
  let platform = 'unknown';
  try {
    platform = new URLSearchParams(window.location.search).get('vk_platform') ?? 'unknown';
  } catch { /* повреждённый query — платформа останется неизвестной */ }
  const version = vk === null ? undefined : vk['version'];
  return {
    platform,
    clientVersion: typeof version === 'string' && version.length > 0 ? version : 'unmeasured',
  };
}

export function VkDiagSheet(): React.ReactElement {
  const [state, setState] = useState<DiagState>({ kind: 'IDLE' });
  const [version, setVersion] = useState<VersionState>({ kind: 'IDLE' });
  const info = readPlatformInfo();

  const run = useCallback(async () => {
    setState({ kind: 'PENDING', platform: info.platform, clientVersion: info.clientVersion });
    const outcome = await requestVkPhoneNumber();
    if (outcome.kind === 'UNSUPPORTED') {
      setState({ kind: 'UNSUPPORTED', platform: info.platform, clientVersion: info.clientVersion });
      return;
    }
    if (outcome.kind === 'FAILED') {
      setState({
        kind: 'FAILED', code: outcome.code,
        platform: info.platform, clientVersion: info.clientVersion,
      });
      return;
    }
    // Форму описываем из того же объекта, что вернул мост: `describeVkPhoneResult`
    // принимает исходные поля, поэтому передаём их заново в исходном виде.
    const shape = describeVkPhoneResult({
      phone_number: outcome.result.phoneNumber,
      sign: outcome.result.sign,
      ...(outcome.result.isVerified === null ? {} : { is_verified: outcome.result.isVerified }),
      ...(outcome.result.isValid === null ? {} : { isValid: outcome.result.isValid }),
    });
    setState({
      kind: 'DONE',
      ...(shape === null ? {} : { shape }),
      platform: info.platform,
      clientVersion: info.clientVersion,
    });
  }, [info.clientVersion, info.platform]);

  const runVersion = useCallback(async () => {
    setVersion({ kind: 'PENDING' });
    const outcome = await requestVkClientVersion();
    if (outcome.kind === 'UNSUPPORTED') { setVersion({ kind: 'UNSUPPORTED' }); return; }
    if (outcome.kind === 'FAILED') { setVersion({ kind: 'FAILED', code: outcome.code }); return; }
    setVersion({ kind: 'DONE', platform: outcome.result.platform, version: outcome.result.version });
  }, []);

  const lines: string[] = [
    `платформа: ${info.platform}`,
    `транспорт: ${detectVkTransport()}`,
    `версия клиента: ${info.clientVersion}`,
  ];
  if (state.shape !== undefined) {
    lines.push(`поля: ${state.shape.fields.join(', ') || 'нет'}`);
    lines.push(`sign: ${state.shape.hasSign ? `есть, ${String(state.shape.signLength)} симв.` : 'нет'}`);
    lines.push(`is_verified: ${state.shape.hasIsVerified ? 'есть' : 'нет'}`);
    lines.push(`isValid: ${state.shape.hasIsValid ? 'есть' : 'нет'}`);
    lines.push(`длина номера: ${String(state.shape.phoneLength)}`);
  }
  if (state.code !== undefined) { lines.push(`код ошибки: ${state.code}`); }

  const versionLines: string[] = [];
  if (version.kind === 'DONE') {
    versionLines.push(`платформа: ${version.platform ?? 'unknown'}`);
    versionLines.push(`версия клиента: ${version.version ?? 'unknown'}`);
  }
  if (version.kind === 'FAILED' && version.code !== undefined) {
    versionLines.push(`код ошибки: ${version.code}`);
  }

  return (
    <main className="sheet">
      <header>
        <h1>{TITLE}</h1>
        <p>{INTRO}</p>
      </header>

      {state.kind === 'PENDING' ? <p role="status" className="notice">Ждём ответ VK…</p> : null}
      {state.kind === 'UNSUPPORTED'
        ? <p role="status" className="notice">Мост VK недоступен: страница открыта вне VK.</p>
        : null}
      {state.kind === 'FAILED'
        ? <p role="status" className="notice">VK вернул ошибку. Отказ пользователя — это тоже результат.</p>
        : null}
      {state.kind === 'DONE'
        ? <p role="status" className="notice">Ответ получен. Снимите скриншот этого блока.</p>
        : null}

      {state.kind === 'IDLE' ? null : (
        <div className="notice">
          <ul>{lines.map((line) => <li key={line}>{line}</li>)}</ul>
        </div>
      )}

      <button type="button" disabled={state.kind === 'PENDING'} onClick={() => { void run(); }}>
        Запросить номер
      </button>

      <hr />

      <p>
        Вторая проверка — реальная версия клиента VK. Нужна для отчёта: контракт
        требует зафиксировать версии клиентов по платформам.
      </p>

      {version.kind === 'PENDING' ? <p role="status" className="notice">Ждём ответ VK…</p> : null}
      {version.kind === 'UNSUPPORTED'
        ? <p role="status" className="notice">Метод недоступен на этом клиенте.</p>
        : null}
      {version.kind === 'FAILED'
        ? <p role="status" className="notice">Метод вернул ошибку — это тоже результат.</p>
        : null}
      {version.kind === 'DONE'
        ? <p role="status" className="notice">Ответ получен. Снимите скриншот этого блока.</p>
        : null}

      {versionLines.length === 0 ? null : (
        <div className="notice">
          <ul>{versionLines.map((line) => <li key={line}>{line}</li>)}</ul>
        </div>
      )}

      <button type="button" disabled={version.kind === 'PENDING'} onClick={() => { void runVersion(); }}>
        Узнать версию клиента
      </button>
    </main>
  );
}
