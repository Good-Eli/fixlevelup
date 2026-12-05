# P01-01.4 — Mini App Foundation + клиентские шторки каналов (`D113`)

Минимальный React/Vite build target для будущего staff Telegram Mini App.
На корневом маршруте `/` сохранён технический экран P01: это по-прежнему
не рабочий интерфейс мастера. Начиная с `P07-ADAPTER-CORE` (`D113`) пакет
дополнительно содержит клиентские шторки каналов — они монтируются **только**
на `/tg/files`, `/max/files` и `/max/request` и не меняют `/`.

## Маршруты (SPA-fallback Vite, путь из `window.location.pathname`)

| Путь | Содержимое |
|---|---|
| `/` | Неизменный технический стенд P01 (`miniapp-foundation-ok`), ноль интерактивных тегов |
| `/tg/files`, `/max/files` | Галерея опубликованных фото заявки (`JPEG / PNG / WebP` по `Q04c-5`), 5-й bootstrap-маршрут, release claim на `pagehide`/`visibilitychange` |
| `/max/request` | Резервный экран подтверждения номера (`MAX_MINIAPP_CONTACT`) с автозакрытием после отправки |
| прочее | Нейтральный экран «Страница не найдена» без технических кодов |

## Транспорт шторки

Стартовый контекст передаётся **только** во `#fragment`: `#ui=<actionToken>&c=<connectionId>`
(общая длина `< 80` символов). Любые `requestHandle`/`requestId`/`initData` в query —
безопасный отказ ещё до сетевого вызова. Платформенные заголовки: `X-Telegram-Init-Data`
или `X-Max-Init-Data` плюс `X-Channel-Connection-Id`; секрет гранта — `X-File-Claim-Secret`.
Платформенный мост (`window.Telegram.WebApp` / `window.WebApp`) читается только на
клиентских маршрутах шторок и только в `src/webapp.ts`; на `/` он не используется.
Секретов в коде нет: `initData` — подписанная платформой строка запуска, её проверяет сервер.

## Dependencies

Runtime: React/React DOM 19.3.1. Набор зависимостей не расширялся (шторки
используют только React): новых пакетов нет, `pnpm-lock.yaml` не менялся.
Dev: Vite 8.3.8, @vitejs/plugin-react 6.3.0, @types/react и
@types/react-dom 19.3.0, внутренний @fixlevelup/tooling.
TypeScript 6.0.3 и test runner Vitest5.1.1 используются из root.
Plugin использует default automatic JSX, без optional Babel/React Compiler.
Hooks plugin остаётся отложенным из-за Babel/gensync beta. Перед stateful/client
business UI нужен отдельный review правил.
Dependency lifecycle scripts запрещены, strict peers и TLS сохранены.

## Запуск из корня (PowerShell)

```powershell
$env:COREPACK_HOME = Join-Path $env:LOCALAPPDATA 'fixlevelup-tooling\corepack'
$env:COREPACK_ENABLE_AUTO_PIN = '0'
$env:COREPACK_DEFAULT_TO_LATEST = '0'
corepack pnpm install --frozen-lockfile --ignore-scripts --strict-peer-dependencies
corepack pnpm run check
corepack pnpm --filter @fixlevelup/miniapp dev
# Только локальный просмотр готового dist, не production server:
corepack pnpm --filter @fixlevelup/miniapp preview
```

Dev/preview слушают 127.0.0.1, strictPort не позволяет молча менять занятый порт.
HTML имеет viewport/lang/robots noindex; preview добавляет X-Robots-Tag.
Noindex не является контролем доступа. Standalone preview не Telegram live test.

## Проверки

Отдельные TypeScript-контексты: src — browser/bundler без Node types;
config/tests — NodeNext. ESLint запрещает Node globals, bare/node: imports,
Nest/Prisma/AWS SDK и API imports в src. Будущие серверные пакеты не должны
попадать в browser graph. Artifact string scan — дополнительная проверка,
не самостоятельное доказательство любых транзитивных зависимостей.

Build wrapper добавляет unprefixed synthetic MINIAPP_SERVER_CANARY перед Vite
build; tests проверяют отсутствие его значения в готовых assets. Это конкретный
build-time canary proof, не разрешение хранить секреты в frontend env.
VITE_* переменные публичны; текущий src не читает env. Source maps отключены.
Внешние fonts/assets не используются.

Vitest Node renderer проверяет markup App и shell-маршрутизацию; preview smoke
проверяет реальные built HTML/JS по HTTP и закрытие listener. Browser
mount/createRoot, hydration, визуальная/mobile/a11y приёмка и Playwright не
проверялись; живые HTTP-маршруты шторки (`POST .../miniapp/files/bootstrap`,
`.../claims`, `.../release`, `.../miniapp/contact/:connectionId`) относятся к
срезам `P07-TG` / `P07-MAX` и здесь только вызываются. Linux/CI/deployment
остаются следующими отдельными gates.
