# P07 staging — один хост, живые каналы MAX/VK

Контур для **Шага 0** плана закрытия `P07`: staging-приёмка `P07-MAX-LIVE`
(`C-tech` → `D` → `C-live`) на реальных платформах, в композиции `T`
(`t-main.ts` + `t-worker.ts`), без изменения релизной сборки `R` (Режим А).

Это **не** production и не Режим Б: `apps/api/tsconfig.build.json` и
`scripts/build-release.mjs` не трогаются, `R`-маршруты не регистрируются.

---

## 1. Ограничения, которые задаёт код, а не вкус

| Ограничение | Где закреплено | Следствие для стенда |
|---|---|---|
| `APP_HOST` строго `127.0.0.1` | `apps/api/src/runtime/config.ts:26` | api/worker/web в `network_mode: host`; публикует их только Caddy на хосте |
| `DB_HOST=127.0.0.1`, `DB_PORT=55432`, `DB_NAME=fixlevelup_dev`, `DB_USER=fixlevelup_runtime` | `infrastructure/database/runtime-database.ts:27-29` | имя БД на стенде — `fixlevelup_dev` (это guard, а не копия dev-машины); PostgreSQL слушает 55432 |
| PostgreSQL **ровно 18.7** (`server_version_num = 180007`, равенство) | `packages/database-tooling/scripts/migration-local.mjs:33` | образ `postgres:18.7-bookworm` пинован |
| `FIXLEVELUP_WEB_ORIGIN` / `FIXLEVELUP_MINIAPP_ORIGIN` — только origin, `https`, порт 443, без пути | `channels/live/readiness-checker.ts:121-141` | `https://fixlevelup.ru`, `https://app.fixlevelup.ru` |
| Адрес вебхука = `${FIXLEVELUP_WEB_ORIGIN}/channels/<slug>/webhook\|callback/<id>` | `channels/live/readiness-checker.ts:154-163` | `/channels/max/*`, `/channels/vk/*` уходят в API на основном домене, `/channels` остаётся Next |
| Mini App и CRM ходят относительными `/api/v1/...` с `credentials: 'same-origin'` | `apps/miniapp/src/sheet-protocol.ts:142`, `apps/web/app/...` | `/api/*` проксируется на всех хостах, которые их отдают |
| Нет self-signed TLS, НУЦ Минцифры РФ в CA-пуле | `channels/live/tls-trust.ts` | Let's Encrypt + `NODE_EXTRA_CA_CERTS=/etc/fixlevelup/certs/russian-trusted.pem` |

---

## 2. Раскладка на хосте

```
/srv/fixlevelup/
  src/                     git-копия репозитория (bind-mount в контейнеры)
  miniapp/                 собранная статика apps/miniapp (отдаёт Caddy)
  reports/                 reportRef артефакты RECORDER
  pnpm-store/              pnpm store (переживает пересборки)
/etc/fixlevelup/
  secrets/staging.env      env стенда (0600, вне git)
  certs/russian-trusted.pem  root+sub CA НУЦ Минцифры
/etc/caddy/Caddyfile       см. infra/staging/host/Caddyfile
/var/lib/fixlevelup/cloud-witness/{revocation,client-files,pending,floor}
```

---

## 3. Шаг 0A — хост

```bash
# 1) на свежей Ubuntu 24.04 от root
git clone <repo> /srv/fixlevelup/src          # или git pull в существующую копию
install -d /srv/fixlevelup
cp -a /srv/fixlevelup/src/infra/staging/host/bootstrap-ubuntu.sh /root/
bash /root/bootstrap-ubuntu.sh
```

Скрипт идемпотентен и делает: swap 4 ГиБ, Docker + compose plugin, Caddy,
ufw (22/80/443), каталоги, root+sub CA НУЦ Минцифры + сборка бандла.
**Он печатает отпечатки CA** — сверьте их с <https://www.gosuslugi.ru/crt>,
прежде чем идти в живые прогоны.

```bash
# 2) DNS: см. отдельный раздел 3A ниже (важны детали панели Beget)
```

---

## 3A. DNS в панели Beget

**Факт на 08.12.2026:** `fixlevelup.ru` → `87.236.19.26` (`ssl.pegas4.beget.com`,
виртуальный хостинг Beget), NS — `ns1/ns2.beget.*`, MX — `mx1/mx2.beget.com`.
То есть домен уже на NS Beget (панель реально управляет зоной), сайт сейчас
стоит на их хостинге, а почта — на их MX.

Нужны **пять A-записей на IP вашего VPS**:

| Имя | Тип | Значение | Зачем |
|---|---|---|---|
| `fixlevelup.ru` | A | `<IP VPS>` | публичный сайт: `/channels`, `/client/*`, вебхуки платформ |
| `www.fixlevelup.ru` | A | `<IP VPS>` | 301 на apex |
| `crm.fixlevelup.ru` | A | `<IP VPS>` | рабочее место сотрудника: `/crm/*`, `/staff/*` |
| `api.fixlevelup.ru` | A | `<IP VPS>` | проба `ADAPTER`: 5 маршрутов `/api/v1/channels/{max,vk}/miniapp/files/*` (`checker-cli.ts:198-226`) |
| `app.fixlevelup.ru` | A | `<IP VPS>` | шторка Mini App (`FIXLEVELUP_MINIAPP_ORIGIN`) |

### Почему CRM на отдельном хосте

`WEB_AUTH_ORIGIN` сравнивается с заголовком `Origin` **побайтово**
(`web-auth.config.ts:20-24`, `auth/http.ts:86`), и на процесс он ровно один.
Разделив хосты, получаем:

| Переменная | Значение | Что от неё зависит |
|---|---|---|
| `WEB_AUTH_ORIGIN` | `https://crm.fixlevelup.ru` | вход и все изменяющие запросы сотрудника |
| `FIXLEVELUP_WEB_ORIGIN` | `https://fixlevelup.ru` | адрес вебхуков `${origin}/channels/{max,vk}/...` и ссылка «/channels» в карточках VK/MAX |

**`FIXLEVELUP_WEB_ORIGIN` не переезжает**: если поменять его на `crm.`, платформы
начнут стучаться вебхуками в CRM-хост. На apex остаются `/crm/*` и `/staff/*`
как 301-редиректы, иначе закладка откроет UI, а любая мутация получит `403`
из-за несовпадения `Origin`.

### Точка входа на CRM-хосте

Корень `crm.fixlevelup.ru/` **не отдаёт лендинг**: Caddy отвечает `302` на `/staff`
(`host/Caddyfile`, правила `@root` и `@bareCrm`). `/staff` — единственный диспетчер,
который по ответу `/api/v1/access` сам выбирает экран
(`apps/web/app/staff/lib/staff-client.ts:329-343`):

| Кто | Куда попадает |
|---|---|
| `TECHNICIAN` | `/staff/master` |
| `MANAGER` | `/staff/manager` |
| `ADMIN` | `/crm/access` |
| без сессии | `/staff/login` |
| `mustChangePassword` | `/staff/password-change` |

Прямой редирект в `/crm/access` был бы ошибкой: мастер и менеджер попали бы в
чужой экран. Голый `/crm` (без раздела) страницы не имеет — он тоже ведёт в
`/staff`, а не в `404`.

**Не трогать:** MX (`mx1/mx2.beget.com`), TXT `v=spf1 redirect=beget.com`,
CNAME `autoconfig`/`autodiscover` → `autoconfig.beget.com`. На них живёт почта
домена, которая остаётся у Beget.

### Порядок в панели

1. **Раздел DNS** → выбрать домен `fixlevelup.ru`.
2. **Создать подзону** для каждого имени: кнопка `+` у блока «Подзоны и записи DNS».
   В поле имени писать **только метку** (`api`, `app`) — Beget сам добавит домен.
   В диалоге «Добавить подзону» **оба переключателя выключить**:
   * «Выбор шаблона для MX-записей» — добавит MX для почты на поддомене, нам не нужен;
   * «Web-master: проверка прав» — потребует чужой код верификации, которого у нас нет.
3. **Быстрое добавление**: `Name` = подзона (`fixlevelup.ru` / `api.fixlevelup.ru` /
   `app.fixlevelup.ru`), `Type` = `A`, `Address IPv4` = IP VPS → «Добавить».
4. **Apex: заменить, а не добавить.** Если у подзоны `fixlevelup.ru` уже есть
   A-запись `87.236.19.26` (хостинг Beget), две записи дадут round-robin и сайт
   будет «моргать». Откройте подзону карандашом и **удалите старую** запись.
5. **MX и TXT не трогать** — на них живёт почта домена.

### Ловушка, которую легко не заметить

В карточке «Бесплатный DomainSSL сертификат для fixlevelup.ru» написано:
*«В момент установки SSL для домена будет автоматически изменена A-запись, если
домен работает на наших DNS»*. То есть **активация этого сертификата вернёт apex
на IP хостинга Beget** и сломает маршрутизацию на VPS. Не заказывайте его.
Он и не нужен — см. 3B.

Признак уже сделанного заказа — TXT-запись `_globalsign-domain-verification=…`
в зоне apex: это доменная валидация GlobalSign (на нём работает DomainSSL у
Beget). Сама запись безвредна, но заказ лучше **отменить** в разделе
«Домены и поддомены» → SSL, пока он не дошёл до выпуска.

### Проверка до запуска Caddy

```bash
node infra/staging/scripts/check-dns.mjs --expect-ip <IP VPS>
```

Скрипт проверяет все три имени, ловит лишние A-записи (round-robin) и CAA,
который мог бы запретить выпуск сертификата. Ожидаемый результат:

```
OK   fixlevelup.ru        -> <IP>
OK   api.fixlevelup.ru    -> <IP>
OK   app.fixlevelup.ru    -> <IP>
DNS preflight passed
```

Обычно записи применяются за минуты (зона уже делегирована Beget).

**Подзоны появляются не мгновенно.** После «Добавить подзону» запись видна в
панели сразу, но в авторитативной зоне (`ns1.beget.com`) — через несколько минут,
и каждая подзона независимо: наблюдалось состояние, когда `app` уже отвечал, а
`api` ещё отдавал `ENOTFOUND`. Это не ошибка настройки. Если через 15–20 минут
имя всё ещё не резолвится — проверьте, что у подзоны действительно сохранена
A-запись (карандаш у имени), и напишите в поддержку Beget.

Диагностика по конкретному имени:

```bash
node -e "const{resolve4,Resolver}=require('node:dns/promises');(async()=>{
  const r=new Resolver(); r.setServers(await resolve4('ns1.beget.com'));
  try{console.log(await r.resolve4('api.fixlevelup.ru'))}catch(e){console.log(e.code)}})()"
```

---

## 3B. TLS: один сертификат на все три имени

**Сертификат выдаётся на набор имён, а не «на сайт».** Один SAN-сертификат может
содержать `fixlevelup.ru` + `api.fixlevelup.ru` + `app.fixlevelup.ru` сразу —
отдельные сертификаты на каждый поддомен не нужны.

Caddy из `host/Caddyfile` выпускает **ровно такой** сертификат автоматически
(ACME HTTP-01, порт 80 уже открыт) и продлевает его сам. Ручных действий нет.

| Вариант | Нужен ли | Комментарий |
|---|---|---|
| Один SAN на 3 имени (Let's Encrypt через Caddy) | **да** | дефолт конфигурации, выпуск ~1 минута |
| Три отдельных сертификата | нет | лишняя работа, три срока продления |
| Wildcard `*.fixlevelup.ru` | нет | требует DNS-01 и API-доступа к зоне Beget |
| «Бесплатный DomainSSL» из панели Beget (3–7 раб. дней) | **нет** | OV-проверка организации; к тому же перезапишет A-запись |
| Бесплатный Let's Encrypt из панели Beget | нет | работает для сайтов **на хостинге** Beget; у нас VPS, сертификат выпускает Caddy |

Проверка после запуска:

```bash
node infra/staging/scripts/check-dns.mjs --expect-ip <IP VPS> --tls
curl -sSI https://api.fixlevelup.ru/health
```

### Риск, который надо проверить на `MAX-L1`

Контракт требует лишь «не self-signed», но MAX — российская платформа, и
не исключено, что её валидатор доверяет только **НУЦ Минцифры**. Если `MAX-L1`
отвергнет вебхук по TLS, план Б — сертификат от российского УЦ (бесплатный от
НУЦ Минцифры или платный у Beget), при этом Caddy продолжает терминировать TLS,
меняется только источник сертификата. Проверяется на первом живом прогоне.

```bash
# 3) Caddy
bash /srv/fixlevelup/src/infra/staging/scripts/deploy-caddy.sh
systemctl status caddy --no-pager
```

`deploy-caddy.sh` копирует конфиг, форматирует, **валидирует**, возвращает
владельца каталогу логов и только потом перезагружает. Порядок важен:
`caddy validate` под root **создаёт** файлы логов, и сервис, работающий под
пользователем `caddy`, затем падает с `permission denied`
(см. §7A). Не запускайте `caddy validate` вручную перед деплоем.

Пока приложения не запущены, сайты будут отдавать `502` — это ожидаемо;
проверять надо `caddy validate` и выпуск сертификатов (появятся после первого
успешного handshake, то есть после шага 0C).

---

## 4. Шаг 0B — данные

```bash
cd /srv/fixlevelup/src

# 1) секреты (все значения независимы, 64 hex)
install -d -m 0700 /etc/fixlevelup/secrets
cp infra/staging/env/staging.env.example /etc/fixlevelup/secrets/staging.env
chmod 0600 /etc/fixlevelup/secrets/staging.env
# заполнить <...>; POSTGRES_PASSWORD сгенерировать первым

# 2) пароль суперпользователя контейнера: тот же, что в staging.env
printf 'POSTGRES_PASSWORD=%s\n' '<тот же 64 hex>' > infra/dev-postgres/.env
chmod 0600 infra/dev-postgres/.env
```

`infra/dev-postgres/.env` и `packages/database-tooling/.env` — **gitignored**;
их читает существующая операторская обвязка (`migration-local.mjs:225`),
поэтому пути не меняем и обходимся без нового кода миграций.

```bash
# 3) поднять данные и проверить идентичность кластера
cd infra/staging
docker compose --env-file /etc/fixlevelup/secrets/staging.env up -d postgres garage
docker compose exec postgres psql -U fixlevelup_dev -d fixlevelup_dev \
  -c "select current_setting('server_version_num')"   # ожидается 180007
docker compose exec garage /garage status
```

```bash
# 4) роли и миграции (ровно тот же путь, что в CI/dev)
docker compose --profile tools run --rm migrate
#    -> fixlevelup_migrator + fixlevelup_runtime, затем prisma migrate deploy
```

```bash
# 5) launch registry (control schema) — шаг 0C, отдельным скриптом
```

> **Чего пока нет.** `launch_control.launch_proofs` создаётся не миграциями, а
> `ensureLaunchRegistry()` (`infrastructure/admission/registry.ts:85`), и вызывать
> его должен владелец control-контура. Скрипт инициализации — часть 0C.

---

## 5. Шаг 0C — допуск процесса и запуск

**`t-main.ts` и `t-worker.ts` нельзя запустить «просто контейнером».** Оба
проходят процессный допуск (`infrastructure/admission/*`):

1. `loadRuntimeAdmission` требует 18 переменных `LAUNCH_*` + `LAUNCHER_PUBLIC_KEY_FILE`
   и проверяет Ed25519-подпись одноразового proof-токена;
2. `admitProcess` требует **живой IPC-канал** к приватному launcher'у
   (`process.send`) и проходит handshake `handshake → approve → active → activate → activated`;
3. launcher держит **сессионный advisory lock** `pg_advisory_lock(557001, objectId)`
   своим соединением весь срок жизни ребёнка (`witness.ts:27`, `process-admission.ts:159-176`);
4. `decideLaunch` выполняет CAS `ISSUED → CONSUMED` в `launch_control.launch_proofs`
   и перепроверяет историю миграций и физический профиль `P07`.

Такой операторский контур в репозитории **уже есть** — `infra/p0305-browser-smoke/launch.mjs`
(полный `holdWitness → signProof → issueProof → superviseLaunch`, production-модули),
но он запинен на профиль `S0` (21 миграция, одноразовая control-база).

Поэтому для стенда добавлены два скрипта, которые **переиспользуют те же
reviewed-модули** и не переписывают алгоритм:

| Файл | Что делает |
|---|---|
| `infra/staging/scripts/init-launch-registry.mjs` | роль `fixlevelup_launcher` (LOGIN, без DELETE/TRUNCATE/DDL), отдельная control-база под `fixlevelup_migrator`, `ensureLaunchRegistry()`, узкие гранты и **позитивная проверка привилегий** |
| `infra/staging/scripts/launch-staging.mjs` | операторский preflight (`verifyP07OperatorProfile`) → witness-lock → `signProof` (профиль `P07`) → `issueProof` → `spawn` ребёнка с IPC → `superviseLaunch` |

Модули берутся из `apps/api/dist-t` — T-сборка уже содержит
`infrastructure/admission/*` (из `R` они исключены, из `T` — нет), поэтому
эфемерная компиляция, как в `p0305`, здесь не нужна.

```bash
cd /srv/fixlevelup/src/infra/staging
set -a; . /etc/fixlevelup/secrets/staging.env; set +a

# 1) control-контур (один раз; --rotate-password при смене пароля лаунчера)
docker compose --profile tools run --rm \
  -e POSTGRES_PASSWORD -e FIXLEVELUP_MIGRATOR_PASSWORD \
  --entrypoint node build infra/staging/scripts/init-launch-registry.mjs
```

> Пароли в `staging.env` пишутся как `POSTGRES_PASSWORD` (суперпользователь
> контейнера) и `FIXLEVELUP_MIGRATOR_PASSWORD` (владелец схемы) — оба нужны
> только шагам 0B/0C и никогда не попадают в дочерний процесс.

```bash
# 2) артефакты (при остановленном стеке) и запуск
docker compose --profile tools run --rm build
docker compose --profile app up -d api worker web
docker compose logs -f api | head -50        # ожидается 'started'
curl -sS https://api.fixlevelup.ru/health    # 200
```

**Статус 0C на 08.12.2026 (реальный прогон на VPS `85.198.84.117`):**

| Компонент | Результат |
|---|---|
| `init-launch-registry.mjs` | ✅ роль, control-база, `launch_control`, узкие гранты, проверка привилегий |
| `launch-staging.mjs --consumer API` | ✅ `API admitted` → `started` |
| `launch-staging.mjs --consumer WORKER` + `checker-cli.js` | ✅ `WORKER admitted` → `started` |
| `launch-staging.mjs --consumer WORKER` + `t-worker.js` | ✅ `WORKER admitted` → `started` (после 0D) |
| API HTTP | ✅ `/health/live`, `/health/ready` → 200 |
| Caddy + TLS | ✅ 4 сертификата Let's Encrypt (apex, www, api, app) |
| Публичный доступ | ✅ apex 200, `/channels` 200, `www` 301, api 200, `/max/app` 200 |

---

## 5A. Шаг 0D — первичная активация облачного журнала (✅ выполнен 08.12.2026)

`t-worker.ts` вызывает `attachWorkerRevocationGate` (`t-worker.ts:338-368`), который
требует `foundation.restore_reconciliation_state.runtime_ready = true`. Значение
ставит только `RevocationReconciler.reconcile` (`reconciler.ts:431,445`), а `t-main.ts`
вызывает его **лишь при `!verdict.blocked`** (`t-main.ts:268`).

На свежей базе вердикт — `SEED_PLACEHOLDER` (`multi-profile-reader.ts:213`), поэтому
reconcile не выполняется, `runtime_ready` остаётся `false`, и **worker не стартует**.

Выход из seed — штатные команды `P07-STORE`: REGISTER → PROBE → SWITCH. Они
выполняются скриптом `scripts/activate-cloud-witness.mjs`, который делает ровно то
же, что CRM «Настройки → Облачный журнал безопасности», но не требует браузера:

```bash
# на хосте, от root
cd /srv/fixlevelup/src/infra/staging
set -a; . /etc/fixlevelup/secrets/staging.env; set +a
docker compose --profile app run --rm \
  -v /etc/fixlevelup/secrets:/etc/fixlevelup/secrets:ro \
  --entrypoint node api /workspace/infra/staging/scripts/activate-cloud-witness.mjs
```

**Фактический результат 08.12.2026:**

```
register  revision #4  17623b8b… (replayed=false)
probe     PASS        — реальный round-trip в Garage/S3
switch    generation=2 revision=17623b8b…
```

После этого `t-main` при следующем старте выполнил reconcile:

```
runtime_ready = t   boot_token = есть   reconciled_db_oid = есть
cloud_witness_state: active_generation=2, revision=17623b8b
```

и `t-worker` стартовал (`WORKER admitted` → `started`). Блокер `MAX-L5` снят.

**Три ловушки API, на которых скрипт спотыкался** (исправлены в нём же):

| Симптом | Причина |
|---|---|
| `400 CLOUD_WITNESS_INVALID` на REGISTER | `If-Match` **запрещён** для register/probe (`forbidIfMatch`, admin-service.ts:495) |
| `switch returned no entityId` | ответ регистрации — `{ applied, replayed, entityId, profileCode, revision }`, идентификатор ревизии в `entityId` |
| `428 PRECONDITION_REQUIRED` на SWITCH | `If-Match` **обязателен** и строго формата `"v<N>"` (`IF_MATCH = /^"v([1-9][0-9]*)"$/`) |

`checker-cli` шага 0D не требует: он не вызывает `attachWorkerRevocationGate`,
поэтому `C-tech` проходится и без активации журнала.

---

## 5B. Шаг 2 — подключения каналов и их конфигурация

Подключение создаётся двумя вызовами (ровно как в CRM «Настройки → Клиентские каналы»):

1. `POST /api/v1/channel-connections` → `connectionId`;
2. `POST /api/v1/channel-connections/:id/configurations` с `configurationDigest`.

`configurationDigest` (`secret-provider.ts:342-361`) — SHA-256 канонического описания
конфигурации **вместе с отпечатком материала секрета**. Поэтому креды обязаны лежать
в окружении под ключом `env:<secretRef>` в формате `parseMaterialPayload`
(`secret-provider.ts:122-186`).

**Имя переменной — это суффикс `secretRef` в верхнем регистре** (`resolveEnvKey`,
`secret-provider.ts:188-194`: `env:max_live` → `MAX_LIVE`), без префикса
`FIXLEVELUP_`:

```jsonc
// MAX  → переменная MAX_LIVE
{"accessToken":"…","activeWebhookSecrets":["…"]}

// VK   → переменная VK_LIVE
{"groupId":"…","confirmationToken":"…","accessToken":"…","appSecret":"…","activeWebhookSecrets":["…"]}
```

Скрипт `scripts/create-channel-connection.mjs` считает digest тем же модулем, что и
сервер, и идемпотентен: повторный запуск переигрывает команду, а не плодит ревизии.

```bash
node infra/staging/scripts/create-channel-connection.mjs \
  --provider MAX --external-id <bot-username> --secret-ref env:max_live
node infra/staging/scripts/create-channel-connection.mjs \
  --provider VK  --external-id <group-id>     --secret-ref env:vk_live
```

Секреты пишутся в `/etc/fixlevelup/secrets/channels.env` (0600, вне git) и
добавляются к окружению api/worker. В чат и в git они не попадают.

---

## 5C. Шаг 3 — `C-tech` (технические пробы каналов)
`checker-cli` выполняет **очередь** ожидающих проверок, а не «всё подряд»
(`runPendingReadinessChecks`, `checker-cli.ts:259`). Поэтому порядок такой:

```bash
# 1. поставить пробы в очередь (оба канала или --provider MAX)
node infra/staging/scripts/request-c-tech.mjs

# 2. выполнить очередь
docker compose --profile app run --rm --entrypoint node worker \
  /workspace/infra/staging/scripts/launch-staging.mjs --consumer WORKER \
  --entry channels/live/checker-cli.js
```

Пять видов проверок (`CHANNEL_CHECK_KINDS`, `admin/types.ts:17`):

| Вид | Что проверяет |
|---|---|
| `CONFIG` | конфигурация непротиворечива, `configurationDigest` сходится |
| `CREDENTIAL` | токен реально работает на платформе |
| `WEBHOOK` | вебхук доставлен и подтверждён, секрет совпадает |
| `TLS` | цепочка сертификатов площадки |
| `ADAPTER` | адаптер канала инициализируется и отвечает |

**Результат прогона 08.12.2026 — 10/10 PASS:**

| Канал | CONFIG | CREDENTIAL | WEBHOOK | TLS | ADAPTER |
|---|---|---|---|---|---|
| MAX (ревизия 2) | ✅ | ✅ | ✅ | ✅ | ✅ |
| VK (ревизия 2) | ✅ | ✅ | ✅ | ✅ | ✅ |

`C-tech` живёт 24 часа (`valid_until` = 09.12 21:19 для MAX и 21:36 для VK),
поэтому `C-tech` → `D` → `C-live` нужно проходить в одно окно.

### Строка подтверждения VK — только из `groups.getCallbackConfirmationCode`

`confirmationToken` — **не произвольная строка**. VK при добавлении сервера
присылает `{"type":"confirmation"}` и сверяет ответ сервера со своей строкой;
при несовпадении статус сервера становится `failed`, хотя HTTP-код ответа 200.
Внешне это неотличимо от «сервер недоступен», поэтому диагностируется отдельно.

Правильное значение даёт метод VK:

```bash
curl -s "https://api.vk.com/method/groups.getCallbackConfirmationCode?group_id=<id>&v=5.199&access_token=<токен>"
# → {"response":{"code":"<8 hex>"}}
```

**Значение не документировать и не копировать в репозиторий.** Строка
подтверждения — секрет наравне с `confirmationToken`; в примерах выше и ниже
она показана как `<8 hex>`. Секрет живёт только в
`/etc/fixlevelup/secrets/channels.env`.

Важно: код из метода и код, показанный в веб-интерфейсе сообщества, **различаются**
([документация VK](https://dev.vk.ru/ru/api/callback/getting-started)). Для сервера,
добавленного через API (`groups.addCallbackServer`), нужен именно код из метода.

Признак проблемы в логе Caddy — VK получает `200` и 8 байт, но
`groups.getCallbackServers` показывает `status: failed`.

### Ключи каналов (обязательны при наличии подключений)

`createMaxTCompositionModule`/`createVkTCompositionModule` падают на старте, если
настроены подключения, а keyring не задан (`max.module.ts:353-360`,
`vk.module.ts:240`). Поэтому в `staging.env` нужны:

```
FIXLEVELUP_MAX_KEYRING_JSON={"kek":[…],"hmac":[…],"numberDigest":[…],"activeKekId":…,"activeHmacKeyId":…,"activeNumberDigestKeyId":…}
FIXLEVELUP_VK_KEYRING_JSON=<тот же самый>
```

**Оба keyring обязаны совпадать.** `NUMBER_DIGEST` считает HMAC номера телефона
(`requests/identity/number.ts:80-90`); при разных ключах один и тот же номер дал бы
разные digest в MAX и VK, и сквозная идентификация клиента между каналами сломалась бы.

Симптом несовпадения ключей на старте: контейнер уходит в `Restarting` с
`{"event":"startup_failed"}`, потому что `SafeLogger` намеренно глотает тексты
ошибок (`runtime/safe-logger.ts:30-37`). Диагностика — запустить `t-main.js`
напрямую и временно вывести stack trace.

### Известные ловушки API (все проверены на практике)

| Симптом | Причина |
|---|---|
| `409 CHANNEL_EVIDENCE_CONFLICT` на `check-runs` | ключ идемпотентности не включает ревизию конфигурации; журнал сверяет `request_digest` (`admin/journal.ts:71`) |
| `CONFIGURATION_DIGEST_MISMATCH` на MAX | `apiBaseUrl` в digest подставляется ВСЕГДА (`readiness-checker.ts:599`), а не только при заданной `FIXLEVELUP_MAX_API_BASE_URL` |
| `CONNECTION_UNKNOWN` на `/channels/vk/callback/*` | API-контейнер не перезапущен после добавления `*_CONNECTIONS_JSON` |
| `SIGNATURE_INVALID` на пробном запросе | в теле нет `secret` (`vk.codec.ts:188`) |
| `VK_CALLBACK_NOT_CONFIRMED` | VK не смог проверить сервер: сначала API отвечал `404`, статус сервера остался `failed` |
| MAX/VK-подключения в CRM с `secretRef` | пробы `CREDENTIAL`/`WEBHOOK` |

---

## 5D. Шаг 4 — `D` (capabilities)

`D` — аттестация того, что **платформа** поддерживает три возможности набора
`REQUEST_CONFIRMATION` (`admin/types.ts:19`): `SERVICE`, `INTERACTIVE`, `BINDING`.
Без слоя `D` не запускается `C-live`, а канал не публикуется.

```bash
node infra/staging/scripts/record-capabilities.mjs --dry-run
node infra/staging/scripts/record-capabilities.mjs
```

Требования проверки готовности (`readiness.ts:145-146`): `status = 'VERIFIED'`,
`source_type <> 'OWNER_ASSUMPTION'`, `valid_until > now`.

**`sourceType` здесь — `REVIEWED_SOURCE`, и это осознанно.** Доказательство
опирается на проверенный исходник адаптера, который вызывает документированный
метод платформы, а `sourceChecksum` — SHA-256 этого файла. Любой может
пересчитать сумму и убедиться, что доказательство не выдумано. `OWNER_ASSUMPTION`
не подходит: слой `D` его отвергает, и `dto.ts:150` прямо запрещает комбинацию
`OWNER_ASSUMPTION` + `VERIFIED`.

| Канал | Возможность | Источник доказательства |
|---|---|---|
| MAX | `SERVICE` | `max.client.ts` — `POST /messages` |
| MAX | `INTERACTIVE` | `max.markdown.ts` — `inline_keyboard` + `message_callback` |
| MAX | `BINDING` | `max.inbox.ts` — `bot_started` / `bot_stopped` |
| VK | `SERVICE` | `vk.client.ts` — `messages.send` (v5.199) |
| VK | `INTERACTIVE` | `vk.living-card.ts` — `keyboard` + `message_event` |
| VK | `BINDING` | `vk.permissions.ts` — `message_allow` / `message_deny` |

**Результат 08.12.2026:** записано 6 строк, все `VERIFIED`, `valid_until`
08.12.2027 (`D` TTL = 365 дней).

### Статус готовности

```bash
node infra/staging/scripts/channel-status.mjs
```

```
MAX  ready=false  B=PASS  C-tech=PASS  D=PASS  C-live=FAIL
     blocker: C-live CHANNEL_EVIDENCE_MISSING
VK   ready=false  B=PASS  C-tech=PASS  D=PASS  C-live=FAIL
     blocker: C-live CHANNEL_EVIDENCE_MISSING
```

Слой `C-live` — шаг 5. `readinessDto` (`views.ts:35-37`) отдаёт только
`ready` / `validUntil` / `blockers`, поэтому состояние слоя выводится из
наличия блокера этого слоя, а не из отдельного поля.

### Сроки годности (`channel_policy_versions`, ревизия 1)

| Слой | TTL | Что это значит |
|---|---|---|
| `C-tech` | **24 часа** | техпробы перепрогоняются раз в сутки |
| `D` | 365 дней | аттестация возможностей платформы |
| `C-live` | 90 дней | результат реального приёмочного прогона |

`validUntil` вердикта — **минимум** из сроков всех выбранных строк
(`readiness.ts:181`), поэтому готовность канала живёт ровно столько, сколько
самый короткий из них, то есть сутки.

---

## 5G. Открытые пункты живой приёмки (на 09.12.2026)

### Что уже закрыто фактами

`prepare-c-live.mjs` проверяет сценарии по фактическому состоянию, а не по
декларации. Результат прогона 09.12.2026:

```
[c-live] MAX-L1: подписок 1, целевая есть, недостающих типов 0 -> ok
[c-live] MAX-L2: подтверждение контакта MAX_BOT_CONTACT|FRESH -> ok
[c-live] MAX-L3: согласие ALLOWED|CUSTOMER_CONSENT -> ok
[c-live] MAX-L5: endpoint 11a5d206… subject 17393729 -> ok
[c-live] MAX-L4: мини-приложение НЕ зарегистрировано
[c-live] прогон НЕ запускается: не готовы MAX-L4
```

| Сценарий | Чем подтверждён |
|---|---|
| `MAX-L1` | TLS 1.3, `Verify return code: 0`, 2 сертификата в цепочке (НУЦ), ровно одна целевая подписка с 6 типами |
| `MAX-L2` | `channel_proofs`: `MAX_BOT_CONTACT` в состоянии `FRESH`, `sender_link_kind=MAX_BOT_HMAC`; создана личность `72571053` |
| `MAX-L3` | `endpoint_bindings`: `cross_channel_mode=ALLOWED`, `basis=CUSTOMER_CONSENT`, согласие связано |
| `MAX-L5` | живой `POST /messages?user_id=17393729` → `200`, доставлено в `chat_id 619667679` |
| `MAX-L6` | граница `P09B`/`P11A` возвращает `not_ready` (статически) |

### Что осталось

| Пункт | Статус | Что нужно |
|---|---|---|
| **`MAX-L4`** — шторка мини-приложения | ✅ **работает с 09.12.2026** | Требовалось три исправления: кнопка переведена на диплинк `https://max.ru/<bot>?startapp=<payload>` (`payload` кнопки `open_app` до шторки не доходит); `authDate` от клиента приходит в миллисекундах (13 цифр), а не секундах; ключ HMAC контакта — **токен бота напрямую**, не производный `HMAC("WebAppData", token)`. Подробности — `docs/P07-MAX-LIVE-CONTRACT.md` §3.4. Живой результат: `POST /miniapp/contact` → `200`, `MAX_MINIAPP_CONTACT FRESH`, пульт → `INTAKE_BUILDER`. |
| `VK-L1` — TLS + Callback | ✅ **проверено 09.12.2026** | `openssl s_client` к `api.vk.com:443`: `Verify return code: 0`; `groups.getCallbackServers` → сервер `id=5 status=ok`. |
| `VK-L2` — `format_data` UTF-16 | ✅ **проверено 09.12.2026** | Живой `messages.send` с `format_data` как **plain JSON** → `response: 518`. Base64 отвергается: `100 format_data contains incorrect JSON`. Наш `vk.format.ts:42` отправляет именно plain JSON — реализация верна. |
| `VK-L4` — переход `ALLOWED → DENIED` | ✅ **проверено 09.12.2026** | Владелец заблокировал сообщения сообщества: пришёл `message_deny`, записан `WEBHOOK_DENY` (11:50:14), endpoint `21822027` → `DENIED`; VK подтвердил `901` и `is_allowed: 0`. После разблокировки — `WEBHOOK_ALLOW` (12:19:19), endpoint снова `ALLOWED`, `messages.send` → `response: 517`. |
| `VK-L3` — экран `D105_NOTICE` | ✅ **проверено 09.12.2026** | Второй аккаунт владельца: показан тёплый экран `D105_NOTICE` с кнопкой «Выбрать способ связи» → открылась `https://fixlevelup.ru/channels`. База подтверждает: `bindings=0`, `proofs=0` — привязок не создано. Аккаунт `21822027` этот тест пройти не может (у него привязка есть), поэтому проверка выполнена именно другим пользователем. |
| `VK-L5` (`VKWebAppGetPhoneNumber`) | ✅ **проверено 09.12.2026** | Диагностика снята на трёх клиентах через `/vk/diag` (он же `/vk/app`): `desktop_web`, `mobile_web` (`m.vk.ru`), `mobile_android`. `expectedAppId=54943836`. Основание верификации — `SERVER_API_REQUIRED` (см. ниже). iOS не измерен: устройства нет. |

**`VK C-live` пройден 09.12.2026: `PASS`, все пять сценариев.**

```
VK-L1  PASS  tls=TLSv1.3/authorized; callback=id=5/status=ok
VK-L2  PASS  format_data plain JSON accepted (message_id=524, cleaned=true)
VK-L3  PASS  D105 active (bindings=0, proofs=0), /channels=200
VK-L4  PASS  direct-send-and-idempotent-replay-ok
VK-L5  PASS  measured 2026-12-09 via /vk/diag on live clients
```

Прогон `c26c7db2-204f-4c90-8bff-85a9990b7ed5`, `participant_ref=21822027`,
приёмка `PASS` до **09.03.2027**. Прямая отправка: `outcome=SENT`,
`idempotentReplayMatched=true`. Готовность VK: `B/C-tech/D/C-live = PASS`, `ready: true`.

**Ловушка при запуске (найдена и обойдена).** Отчёт приёмки по умолчанию пишется в
`/var/lib/fixlevelup/live-reports` (`live-acceptance-runner.ts:866`), а этот каталог
в compose **не смонтирован**. Прогон `f5633b10` записал `PASS` в БД со ссылкой на
отчёт, но сам файл остался в слое контейнера и был потерян. Поэтому запускать
раннер нужно с явным каталогом:

```
-e FIXLEVELUP_LIVE_REPORT_DIR=/srv/fixlevelup/reports/live
```

Повторный прогон `c26c7db2` выполнен с этой переменной — артефакт на месте
(`/srv/fixlevelup/reports/live/c26c7db2-….json`, 2258 байт, режим 0600).

**Вторая ловушка: `fieldShapes` в `vkL5`.** Scrubber отчёта
(`report-store.ts:152`) разрешает ключ `phone_number` (он в списке запрещённых
ПД-ключей) только если значение — имя типа из `FIELD_SHAPE_TYPE_NAMES`
(`string`, `boolean`, `number`, `object`, `null`, `absent`). Запись `string(11)`
приводит к `REPORT_CONTAINS_FORBIDDEN_KEY` и молчаливому `startup_failed`.
Правильно — строго имена типов; длины переносятся в `detail`.

**Третья ловушка: диагностика `startup_failed`.** Раннер глотал причину отказа
(`SafeLogger` намеренно не пишет произвольные сообщения). Добавлен ограниченный
вывод под флагом `FIXLEVELUP_DEBUG_STARTUP=1` — имя ошибки и первые 300 символов
сообщения (`live-acceptance-runner.ts`). Без него причина не видна вообще.

**Дефект моста, найденный живым прогоном 09.12.2026 (исправлен).** Первая версия слушала только DOM-событие `message`. В браузере это работало (`desktop_web` → `isValid`), а на телефоне номер подтверждался и шторка «отваливалась по таймауту». Причина установлена по исходнику официального `@vkontakte/vk-bridge@2.15.0`: на нативных клиентах ответ приходит DOM-событием **`VKWebAppEvent`** с `event.detail = { type, data }`, а `message` используется только в web/iframe (`d = l ? "message" : "VKWebAppEvent"`). Транспорт определяется так же, как в библиотеке: `window.AndroidBridge` → Android, `window.webkit.messageHandlers.VKWebAppClose` → iOS, иначе web. Исправление: `detectVkTransport()` + подписка на оба имени события + чтение `data` либо `detail`; в диагностике показывается строка «транспорт».

| Платформа | `phone_number` | `sign` | `is_verified` | `isValid` | Транспорт | Дата |
|---|---|---|---|---|---|---|
| `desktop_web` | есть, 11 симв. | есть, 43 симв. | нет | **есть** (`true`) | web | 09.12.2026 |
| `mobile_web` (`m.vk.ru`) | есть, 11 симв. | есть, 43 симв. | нет | **есть** (`true`) | web | 09.12.2026 |
| `mobile_android` | есть, 11 симв. | есть, 43 симв. | **нет** | **нет** | android | 09.12.2026 |
| `iOS` | — | — | — | — | — | не измерено (нет устройства) |

**Закономерность:** признак `isValid` приходит только через **web-транспорт**
(`desktop_web`, `mobile_web`), а на нативном Android не приходит **ни один** булев
признак — только `phone_number` и `sign`. Значит «подтверждённость» номера
клиент сообщает непоследовательно, и опираться на неё нельзя.

**Второй дефект моста (найден 09.12.2026, исправлен).** Кнопка проверки висела по
таймауту и в вебе, и на телефоне. Причина: запрос уходил «веером» во все каналы
сразу. На нативном клиенте `window.parent === window`, поэтому ветка
`parent.postMessage` срабатывала всегда — запрос уходил в никуда, и код ждал ответ
60 секунд. Теперь отправка идёт **строго через канал своего транспорта**, а при
отсутствии канала сразу возвращается `UNSUPPORTED` (тест
«не отправляет запрос, если канала транспорта нет»).

**Про негативный тест `VK-L5` и `VKWebAppValidatePhone`.** Метода
`VKWebAppValidatePhone` **нет** в списке поддерживаемых обработчиков официального
`@vkontakte/vk-bridge@2.15.0` (проверено по исходнику `browser.min.js`), хотя он
описан в разделе «Подтверждение номера» документации VK. Вызов такого метода на
клиенте не отвечает никогда — поэтому кнопка и была убрана, а вместо неё
добавлен `VKWebAppGetClientVersion` (он в списке есть).

Негативный тест «аккаунт без подтверждённого телефона» на практике **недостижим**:
VK выдаёт `sign` для номера, привязанного к аккаунту, а аккаунт без номера в VK не
создать. Поэтому основание верификации фиксируется как `SERVER_API_REQUIRED`:
`sign` доказывает, что номер выдан VK этому пользователю, но не доказывает
верификацию; на Android клиент вообще не сообщает признак. Подтверждённость
обязан определять сервер.

**Ключевое расхождение, которое и должен был поймать `VK-L5`:** на `desktop_web`
приходит `isValid`, а на `mobile_android` **не приходит ни одного** булева признака —
только `phone_number` и `sign`. То есть «подтверждённость» номера на Android
клиент не сообщает вовсе. Вывод для `vkPhoneServerVerificationBasis`:
`SERVER_API_REQUIRED` — `sign` доказывает, что номер выдан VK этому пользователю
(`§8.3`: подпись покрывает `appId`+`userId`+`phone_number`), но не доказывает, что
номер верифицирован. Значит подтверждённость обязан определять сервер, а не клиент.

**Зафиксированные факты `VK-L5` (по скриншотам владельца):**

**Настройки VK Mini App (`app_id 54943836`), проверено 09.12.2026 по скриншотам владельца:**

| Поле | Состояние | Что нужно |
|---|---|---|
| Состояние для пользователей | ❌ **Отключено** | Включить: без этого приложение недоступно по URL и мост не отвечает |
| Мобильное приложение (WebView) | ✅ `https://app.fixlevelup.ru/vk/app` | — |
| Десктопная версия сайта (iframe) | ❌ пусто | `https://app.fixlevelup.ru/vk/app` — нужно для `VK-L5` на Web |
| Мобильная версия сайта (iframe) | ❌ пусто | `https://app.fixlevelup.ru/vk/app` — нужно для `VK-L5` на `m.vk.ru` |
| Базовый домен | — | **поля нет** в актуальном интерфейсе VK; вместо него три URL выше |
| Консоль Eruda | отключена | не нужна |

**Почему нужны все три URL.** `VK-L5` обязан зафиксировать форму ответа на **четырёх** платформах: iOS, Android (нативное приложение → «Мобильное приложение»), Web (десктоп → «Десктопная версия сайта»), `m.vk.ru` (мобильный браузер → «Мобильная версия сайта»). Незаполненное поле = платформа не запускается.

### Порядок запуска `C-live`

```bash
# 1. проверка фактов и запись доказательств
#    (запускается ВНУТРИ контейнера: там есть `pg`; секреты монтируются только на чтение)
docker compose --profile app run --rm \
  -v /etc/fixlevelup/secrets:/etc/fixlevelup/secrets:ro \
  --entrypoint node api /workspace/infra/staging/scripts/prepare-c-live.mjs

# 2. прогон матрицы (нужен id запуска из шага StartChannelLiveAcceptance)
FIXLEVELUP_LIVE_ACCEPTANCE_RUN_ID=<uuid> \
FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE=/srv/fixlevelup/reports/live-probes.json \
  node .../channels/live/live-acceptance-runner.js
```

`MAX-L4` проверяется **по факту**, а не по флагу: достаточно строки
`channel_proofs.method = 'MAX_MINIAPP_CONTACT'` — она появляется только после
полного прохода «диплинк → шторка → контакт → `POST /miniapp/contact` → HMAC».
Флаг `--miniapp-registered` оставлен для совместимости и лишь добавляет пометку
в отчёт.

`prepare-c-live.mjs` **не запускает** прогон, пока не готов хотя бы один сценарий:
`FAIL` в истории приёмки хуже, чем отсутствие записи.

Результат прогона 09.12.2026 (`/srv/fixlevelup/reports/live-probes.json`, режим `0600`):

```json
{
  "maxL1": { "ok": true, "detail": "tls+tls13; subscriptions=1; missing=none" },
  "maxL2": { "ok": true, "detail": "MAX_BOT_CONTACT proof present" },
  "maxL3": { "ok": true, "detail": "cross-channel ALLOWED/CUSTOMER_CONSENT" },
  "maxL4": { "ok": true, "detail": "MAX_MINIAPP_CONTACT proof present (deeplink + HMAC verified)" },
  "maxL5EndpointId": "11a5d206-ce23-43b1-adf6-598a063fa363"
}
```

### Очистка устаревших карточек и ПД

- `REISSUE_WITH_CLEANUP` удаляет старую карточку бота (`DELETE /messages?message_id=`), а не оставляет её с текстом «Сообщение обновлено ниже». Проверено на живом API: своё сообщение — `200 {"success":true}`, сообщение клиента — `403 access.denied`.
- Два застрявших `CONTACT`-события переведены в `IGNORED` со scrub по `D106` (обнулены `proof_*`, `sender_link_*`, `text_*`, выставлен `pii_scrubbed_at`). Строк с ПД в `channel_inbox` — 0.

### Кэширование оболочки мини-приложения (важно при каждой выкладке)

`app.fixlevelup.ru` отдаёт `index.html` с `Cache-Control: no-store`, а файлы
`assets/*` — с `immutable` (у них хэш содержимого в имени). Без этого WebView
мессенджера продолжает открывать старый `index.html`, который ссылается на уже
удалённый бандл: 09.12.2026 телефон запрашивал `index-BHIrD8P8.js`, хотя на
диске лежал новый бандл, — **новых запросов к серверу не было вовсе**, и правка
«не доезжала».

Матчер в `infra/staging/host/Caddyfile` — инверсия `not path /assets/*`, а не
`path /index.html`: `try_files` переписывает `/max/app` → `/index.html` уже
**после** матчинга заголовков, поэтому проверка по `path /index.html` на deep
link не срабатывает.

### Доставка стартового параметра шторки (`Q21`)

MAX передаёт параметр двумя путями, читаются оба (`startParamFrom`):

1. `initData.start_param` — SDK разбирает `WebAppData` из хэша адреса
   (`getParamFromHashOrStorage`) с `decodeURIComponent`, затем кэширует в
   `sessionStorage`;
2. `?WebAppStartParam=` в query — приходит на первом кадре, до готовности моста.

Живой запрос из WebView (09.12.2026, `Mozilla/5.0 (Linux; Android 10; K; wv)`):

```
GET /max/app?WebAppStartParam=c_d04079e5-c8b0-408c-b30a-56eeeb0c4a2a  200
```

**Ловушка, которую легко не заметить:** MAX кладёт `initData` в **хэш** адреса
(`#WebAppData=…`). Поэтому проверка «хэш пуст» ложна, и стартовый параметр не
читается вовсе. Порядок обязан быть таким: сначала разобрать фрагмент, и только
при отказе — брать `start_param` из строки запуска. Именно этот дефект давал
«Подтверждение через шторку сейчас недоступно» без единого сетевого запроса
(веб-клиент и Android, 09.12.2026).

Если шторка открыта **не** из нашей кнопки (а из точки входа мини-приложения),
`WebAppStartParam` отсутствует. С 09.12.2026 такой вход тоже работает: шторка
запрашивает `POST /api/v1/channels/max/miniapp/context`, и сервер определяет
подключение по подписи `initData` (перебор настроенных ботов). Клиентские
значения не принимаются. Подробности — `docs/P07-MAX-LIVE-CONTRACT.md` §3.5.

**Ловушка:** маршрут обязан быть в `MAX_ROUTE_FAMILY_POLICIES` с `rawBody: true`
(`max.module.ts:132`), иначе отвечает `400 BAD_REQUEST` — HMAC считается по сырым
байтам, а распарсенный JSON без `rawBody` отклоняется fail-closed.

---

## 5F. Q21 — формат кнопки `open_app` в MAX (проверено 08.12.2026)

MAX принимает в `open_app.web_app` **только username бота**. URL шторки и
числовой `contact_id` отвергаются с `404 not.found`
(`Link not found with pk = LinkPK{name='…', space=TAMTAM}`).

`payload` ограничен `[A-Za-z0-9_-]`: `ui=…&c=…` даёт
`400 proto.payload` («does not match required pattern»). Рабочий формат —
`ui_<token>_c_<uuid>` либо `c_<uuid>`.

Поэтому в `staging.env` нужна переменная (значение = `external_connection_id`):

```
FIXLEVELUP_MAX_BOT_USERNAME=se15281630_bot
```

Без неё кнопки «открыть шторку» уходят с URL в `web_app` и в `LIVE` не работают.
С ней параметры шторки едут в `payload`, а миниапп читает их из
`initData.start_param` (`readStartParam` → `startParamToFragment`).

---

## 5E. Шаг 5 — `C-live` ✅ MAX пройден 09.12.2026

Матрица `MAX-L1..L6` пройдена целиком, запуск `13a7e445` в состоянии `DONE`,
приёмка записана со `status = PASS` (действует до **09.03.2027**).

```
MAX-L1 -> PASS | tls+tls13; subscriptions=1; missing=none
MAX-L2 -> PASS | MAX_BOT_CONTACT proof present
MAX-L3 -> PASS | cross-channel ALLOWED/CUSTOMER_CONSENT
MAX-L4 -> PASS | MAX_MINIAPP_CONTACT proof present (deeplink + HMAC verified)
MAX-L5 -> PASS | outcome=SENT
MAX-L6 -> NOT_READY | P09B/P11A boundaries return not_ready
```

### Порядок (два скрипта, оба — в контейнере `api`)

```bash
# 1. создать запуск (административный HTTP, If-Match + Idempotency-Key)
docker compose --profile app run --rm \
  -v /etc/fixlevelup/secrets:/etc/fixlevelup/secrets:ro \
  --entrypoint node api /workspace/infra/staging/scripts/start-c-live.mjs \
  --provider MAX --nonce "$(date -u +%Y%m%dT%H%M%S)"

# 2. исполнить матрицу ЧЕРЕЗ LAUNCHER, не напрямую
docker compose --profile app run --rm \
  -v /etc/fixlevelup/secrets:/etc/fixlevelup/secrets:ro \
  -e FIXLEVELUP_LIVE_ACCEPTANCE_RUN_ID=<runId> \
  -e FIXLEVELUP_LIVE_PROBE_EVIDENCE_FILE=/srv/fixlevelup/reports/live-probes.json \
  -e FIXLEVELUP_LIVE_REPORT_DIR=/srv/fixlevelup/reports/live \
  --entrypoint node api infra/staging/scripts/launch-staging.mjs \
    --consumer WORKER --entry channels/live/live-acceptance-runner.js
```

**Обязательно через `launch-staging.mjs`.** `RECORDER` и `checker-cli` вызывают
`loadRuntimeAdmission` + `admitProcess` (Ed25519-одноразовый пропуск + IPC к
приватному launcher'у). Прямой `node dist-t/channels/live/live-acceptance-runner.js`
падает с `startup_failed` **без текста** — `SafeLogger` не печатает причину.
`launch-staging.mjs` уже содержит нужный entry в `ENTRY_ALLOWLIST`.

### Окно `C-tech`

`C-tech` живёт 24 часа: истёк 09.12.2026 в 21:19 (MAX). При следующем прогоне
сначала `request-c-tech.mjs` (10 минут), иначе `StartChannelLiveAcceptance`
отклонится с `CHANNEL_EVIDENCE_MISSING`.

---

## 5H. Шаг 7 — публикация канала в каталоге ✅ MAX опубликован 09.12.2026

```bash
docker compose --profile app run --rm \
  -v /etc/fixlevelup/secrets:/etc/fixlevelup/secrets:ro \
  --entrypoint node api /workspace/infra/staging/scripts/publish-channel.mjs --provider MAX
```

Скрипт проходит три команды контракта: `CreateChannelOptionDraft` →
`ValidateChannelPublication` → `PublishChannelCatalog`. Заголовки строго по
контракту: `validate` **запрещает** `If-Match`/`Idempotency-Key`, `publish`
**требует** оба и `expectedDraftVersions` в теле.

Результат:

```
проверка пройдена: {"valid":true,"currentCatalogVersion":1,
                    "items":[{"provider":"MAX","publishable":true,"blockers":[]}]}
опубликовано: {"applied":true,"rowVersion":2}
публичный каталог: 1 шт. -> MAX
```

`GET /api/v1/public/customer-channels?purpose=REQUEST_CONFIRMATION` отдаёт:

```json
{ "items": [ { "provider": "MAX", "label": "MAX", "displayOrder": 10, "supportedActions": [] } ] }
```

`supportedActions: []` — намеренно: действия появятся в `P09B`.

### Ловушки формы ответа (проверено на живом API)

| Что | Фактическая форма |
|---|---|
| Версия каталога | `data.rowVersion` (не `catalogVersion`); `data.catalogVersionId` — UUID каталога, не число |
| Черновик | `data.options[].draft = { optionVersionId, revision, rowVersion, … }` |
| `draftIds` в validate/publish | именно `optionVersionId`, а не `optionId` |
| `expectedDraftVersions` | `{ "<optionVersionId>": draft.rowVersion }` |

---

## 6. Дисциплина ресурсов (2 vCPU / 4 ГиБ / 40 ГиБ)

* swap 4 ГиБ уже создан скриптом — `next build` без него падает по OOM;
* `build` запускать **при остановленном стеке** (`docker compose --profile app down`
  не удаляет данные: тома именованные);
* Playwright-браузеры и `vitest` на стенде **не запускаются** — это локально/CI;
* после сборки: `docker builder prune --filter until=24h` (адресно, без `-a`).

---

## 7. Известные шероховатости

1. **PEM в env.** `FILE_LEDGER_SIGNING_PRIVATE_KEY_PEM` / `CLOUD_WITNESS_MANIFEST_PRIVATE_KEY`
   читаются как строка (`bootstrap/t-main.ts:127`), а многострочный PEM в `env_file`
   не помещается. Решено в `launch-staging.mjs`: launcher читает файлы из
   `/etc/fixlevelup/secrets/` и передаёт их **только в окружение ребёнка**;
   в `staging.env` этих переменных нет.
2. **`CLOUD_WITNESS_ENDPOINT`** — константа Yandex (`config.ts:32`); на стенде
   Garage подключается только через `CLOUD_WITNESS_ENDPOINT_OVERRIDE`.
3. **Имя БД `fixlevelup_dev`** на стенде выглядит как dev-база, но это staging.
   Переименовать нельзя: guard в коде.
4. **`C-tech` живёт 24 часа** (`P07-MAX-LIVE-CONTRACT §1.2`), поэтому шаги
   «C-tech → D → C-live» проходятся одним окном, а не растягиваются.

## 7A. Ошибки, пойманные на реальном прогоне 08.12.2026

Всё ниже исправлено в файлах этого каталога; список — чтобы не наступить снова.

| Симптом | Причина | Исправление |
|---|---|---|
| `open /var/log/caddy/api.access.log: permission denied` | Caddy работает как `caddy`, а каталог логов отсутствовал; файлы от прошлого запуска принадлежали `root` | `install -d -o caddy -g caddy /var/log/caddy` + `chown -R` в bootstrap |
| Caddy 2.6.2 из архива Ubuntu | архив отдаёт версию 2022 года | официальный репозиторий Caddy (2.11.9) |
| `NODE_EXTRA_CA_CERTS: bad end line` | файлы НУЦ скачиваются с CRLF и без перевода строки в конце | `sed 's/\r$//'` + явный `\n` после каждого сертификата |
| `AuthorizationHeaderMalformed ... expected: '.../garage/...'` | Garage объявлял регион `garage`, а `CLOUD_WITNESS_REGION` — литерал `ru-central1` | `s3_region = "ru-central1"` в `garage.toml` |
| `Missing FILE_LEDGER_SIGNING_PRIVATE_KEY_PEM` | контейнер монтировал только `certs/`, не `secrets/` | монтирование **четырёх PEM-файлов** (не каталога — иначе ребёнок увидел бы `LAUNCH_CONTROL_PASSWORD`) |
| `ConfigurationError ['APP_HOST','APP_PORT']` у worker | `t-worker.ts` тоже вызывает `loadConfig` | `APP_HOST`/`APP_PORT` добавлены в `environment` сервиса `worker` |
| `.env` чужой dev-машины в дереве | архив собирался с `.env` | три файла удалены, остались только созданные на стенде |
| `RevocationRuntimeGate is not ready` у `t-worker` | seed-состояние witness, reconcile не выполняется | шаг 0D (активация журнала) |

---

## 8. Что этот контур НЕ делает

* не выполняет Режим Б (cutover в `R`) и не меняет `R`-файлы;
* не публикует каналы: публикация — отдельная команда `P07-ADM` после `C-live`;
* не заменяет приёмку владельца и не является production deployment.
