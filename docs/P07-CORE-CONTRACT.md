# P07 — ядро контракта реализации

**Редакция 0.1 · 30.11.2026 · к приёмке.** Основание — [сценарии v0.8](P07-SCENARIOS.md), [план](P07-PLAN.md), [аудит спецификации](P07-01-SPEC.md) и сверка исходного кода на `8ea0e02`.

Документ фиксирует сквозные сущности, которые используют все подэтапы P07: идентичность номера, доказательство платформы, согласие канала, актор `C`, идемпотентность, словарь клиентских статусов, видимость P06, активность и коды отказа. Контракты подэтапов — [01](P07-01-CONTRACT.md), [02](P07-02-CONTRACT.md), [03](P07-03-CONTRACT.md), [04](P07-04-CONTRACT.md), [05](P07-05-CONTRACT.md), [06](P07-06-CONTRACT.md), [адаптеры](P07-ADAPTER-CONTRACT.md).

**Граница документа.** Это проектный контракт, не реализация. Ни одна таблица, колонка, проверка или команда отсюда не создана. Миграции P01–P05 не переписываются: все изменения добавочные.

---

## 0. Решения владельца

Решения согласованы с владельцем 30.11.2026 и действуют как обязательные. D71–D76 добавлены 02.12.2026 и уточняют только очередь А1.2, путь её авторизации и привязку телефонной заявки (включая первый контакт с неизвестным номером); остальные решения не меняются. Отклонённые варианты сохранены, чтобы к ним не возвращались повторно.

| ID | Статус | Решение |
|---|---|---|
| **D1** | **утверждено** | Новая третья форма создания `REPAIR` в БД: актор `C` + статус `NEW` + предпочтение `MESSENGER` + ровно одна запись происхождения канала, без телефонных строк и без `request_channel_choices`. Заявка из бота попадает в общую очередь `NEW` рядом с телефонными |
| **D2** | **утверждено** | Отдельная сущность запрета звонка `request_call_policies` с режимами `DO_NOT_CALL` / `UNSPECIFIED`; право на звонок по-прежнему требует `GIVEN` |
| **D3** | **утверждено** | Новый `actor_type='C'` + колонка `actor_channel_endpoint_id` + новая формула `principal`. Платформа создавшей заявки указывается явно (см. §4.6) |
| **D4** | **утверждено в изменённом виде** | Одна таблица `consent_records`, но привязка обязательна: у строки есть либо веб-сессия, либо аккаунт мессенджера, третьего не дано. Отдельная таблица `channel_consent_records` **отклонена**; вариант «согласие без привязки» **отклонён** как создающий непроверяемое согласие |
| **D5** | **отклонено** | Версионирование строк workflow не вводится: проект до релиза, заявок нет, а новая строка `C` не совпадает с прежними по актору. Взамен — защитный тест (§15) |
| **D6** | **утверждено** | Клиентский словарь: `ACCEPTED`/`UNDER_REVIEW`/`IN_PROGRESS`/`CLOSED`/`CANCELLED`/`UNKNOWN` |
| **D7** | **утверждено в изменённом виде** | Отдельная метка источника для каждого мессенджера: `CHANNEL_TG`, `CHANNEL_VK`, `CHANNEL_MAX` (COMPANY scope), а не одна общая `CHANNEL_BOT` |
| **D8** | **утверждено** | Номер хранится и как digest для поиска, и как шифротекст на уровне идентичности, новый `PayloadKind='IDENTITY_PHONE'` |
| **D9** | **утверждено** | Отказ в доступе к чужой истории всегда `404 NOT_FOUND`, никогда `403` |
| **D10** | **утверждено** | Срок свежести доказательства — 15 минут. Сейчас значение в конфиге; переезд в админку — P07-06 |
| **D11** | **утверждено, уточнено 01.12.2026 и 02.12.2026** | Код обращения А1.2: одна буква + три цифры, случайный, уникален среди действующих черновиков. Менеджер видит всю очередь А1.2 своего города; фильтр списка по коду заменён сопоставлением по действующему коду (D71). Квоты действуют при выдаче кода. Сопоставление требует действующего кода и городского права, **повторяемо** в пределах лимитов с аудитом каждого раскрытия; одноразова только конвертация в заявку |
| **D12** | **утверждено, уточнено 02.12.2026** | Очередь черновиков самозвонка не скрывается от менеджеров: видна в пределах города. Уточнение D71: очередь **единая на весь город** и не делится по зонам, сменам или исполнителю |
| **D13** | **утверждено** | Невостребованный черновик через 7 дней обезличивается: данные удаляются, факт остаётся |
| **D14** | **утверждено** | Один сквозной `public_number` для всех заявок; клиент видит его и в истории, и при создании |
| **D15** | **утверждено** | Несколько одновременных заявок у одного клиента разрешены без ограничений |
| **D16** | **утверждено** | P07-01 закрывается серверной логикой без HTTP-маршрутов; транспорт — в адаптерах |
| **D17** | **утверждено** | Имя контакта при отсутствии в профиле платформы — заглушка «Клиент канала» |
| **D18** | **утверждено** | Клиент получает только номер заявки, внутренний UUID не передаётся до P07-04 |
| **D19** | **утверждено: вариант B** | MAX ограничивает использование номера взаимодействием с текущим ботом. Владелец выбрал **отдельное согласие клиента**: при первом обращении из MAX клиент видит отдельный текст и явно разрешает использовать подтверждённый номер для доступа к истории во всех каналах. Без этого согласия привязка MAX работает в режиме `LOCAL_ONLY` — клиент видит только заявки, созданные из этого же аккаунта. Механика — §2.6 и §2.7 |
| **D20** | **утверждено фактом** | Telegram: доказательство принимается только при `contact.user_id === message.from.id`. Отсутствие `user_id` — отказ, не неявное подтверждение. Тест на Android/iOS/Desktop выполняется **перед запуском бота**, не перед началом кода |
| **D21** | **утверждено фактом** | VK: `VK_MINIAPP_CONTACT` зарезервирован схемой, но отклоняется ограничением БД |
| **D22** | **утверждено** | VK не участвует в оформлении заявки из бота в первой версии. Заявка от VK-пользователя создаётся только через сайт, как обычная веб-заявка с F-сессией. Оформление в VK-боте — отдельный подэтап после живого теста признака верификации |
| **D23** | **утверждено** | Порядок работ: сначала завершаются документы, код не начинается. P07-01a стартует только после отдельного разрешения владельца |
| **D24** | **утверждено, риск принят** | MAX: собственного согласия клиента считается достаточным для межканального использования номера. Официальные источники MAX такого основания **не подтверждают**, но владелец принял риск. Приватный режим `LOCAL_ONLY` остаётся значением по умолчанию; общая история включается только при явном согласии |
| **D25** | **утверждено** | Б3.1: заявка, созданная в новом аккаунте до подтверждения связи, остаётся видимой для создавшего её аккаунта при действующем доступе и появляется в истории прежней идентичности при действующей межканальной связи по §4.4 контракта P07-02. Переносить `identity_id` у неё нельзя — исходная принадлежность неизменна |
| **D26** | **утверждено** | Черновик самозвонка (А1.2) создаётся только с сайта, в контексте F-сессии. Создание черновика из бота не поддерживается |
| **D27** | **утверждено** | Любое клиентское сообщение привязано к заявке. Обращение без заявки создаёт задачу менеджеру, а не «сообщение без заявки» |
| **D28** | **утверждено** | Приглашение в группу истории действует **3 дня** от создания. Просроченное не продлевается, создаётся новое |
| **D29** | **утверждено** | Не более **5 активных** приглашений одновременно на группу-источник. Исчерпание — `QUOTA` |
| **D30** | **утверждено** | Отозвать приглашение может **любой действующий участник группы**, не только инициатор. Исполнитель и инициатор различаются в аудите |
| **D31** | **утверждено, риск принят** | Об удалении из группы уведомляют, если канал доступен. Удаление и его факт записываются всегда; недоставка не отменяет удаление |
| **D32** | **утверждено** | Черновик самозвонка сохраняет содержимое формы целиком — технику, неисправность, адрес, пожелание по визиту, запрет звонка, — **кроме телефона и имени**. Телефон и имя вносит менеджер при звонке; заявка получает отметку «Не подтверждён клиентом» |
| **D33** | **утверждено** | CAPTCHA отложена. По [сценарию А1.2](P07-SCENARIOS.md#L130) выдача кода требует действующей F-сессии, лимита по источнику, общего лимита и защиты от повторов. Черновики создаются на сайте (D26) |
| **D34** | **утверждено** | Неизвестный исход отправки: если платформа умеет сообщать статус доставки, обработчик перепроверяет его через паузу; если не умеет — повтор не выполняется, попытка остаётся `UNKNOWN` и видна менеджеру |
| **D35** | **утверждено** | Скан `PII_REJECTED` в черновике запрещает только `phone`, `name`, `contact` и их варианты; **адрес разрешён**, потому что он всё равно попадает в заявку при звонке. Снимает противоречие между DTO черновика и правилом проверки |
| **D36** | **утверждено, уточнено 02.12.2026** | Уведомление об удалении из группы **не отменяется** отсутствием доставки: удаление и его факт фиксируются всегда. Уточнение: «удаление не лишает человека его собственного канала» означает, что **удаление само по себе** не отзывает личный канал, но не гарантирует его наличие. Канал мог отсутствовать **заранее** — после блокировки бота, отвязки или перевыдачи номера (D41). Поэтому получатель выбирается из действующих привязок до вставки уведомления; если действующих нет, строка уведомления не создаётся, а причина `NO_ACTIVE_ENDPOINT` пишется в аудит удаления. Состояние `SKIPPED` по-прежнему не вводится: у созданной записи адресат всегда есть |
| **D37** | **утверждено** | Попытка доставки получает признак `in_flight`, записываемый до сетевого вызова. Без него сбой до отправки и после отправки неразличимы, хотя действия противоположны |
| **D38** | **утверждено** | Текст общего обращения без заявки хранится в `inquiry_payloads` с тем же шифрованием, что ячейки заявки: `request_payload_cells` требует `request_id`, которого ещё нет |
| **D39** | **утверждено** | У попытки доставки есть `reconciliation_key` — детерминированный ключ, известный до отправки. По нему уточняется исход, когда внешний идентификатор не вернулся. Уточнение выполняется только если платформа принимает ключ и умеет отвечать; иначе исход честно остаётся `UNKNOWN` |
| **D40** | **утверждено** | У уведомления об удалении всегда есть конечный исход: `SENT`, `FAILED` или `UNDELIVERABLE` (канал отозван до отправки). Состояния «висит в ожидании вечно» нет |
| **D41** | **утверждено** | Членство в группе относится к номеру, а не к каналу. Отзыв привязки, блокировка бота и долгое отсутствие **не** завершают членство: при возврате клиента доступ восстанавливается без нового приглашения |
| **D42** | **утверждено** | Шестая настройка видимости `notify_others`: получать уведомления по заявкам других участников группы. По умолчанию `false` — уведомления приходят только владельцу заявки |
| **D43** | **утверждено, граница уточнена 01.12.2026** | В изолированном P07-01 новый номер создаёт идентичность. Подтверждённый известный номер с нового аккаунта позволяет привязку к открытой идентичности и чтение её истории в пределах режима канала, независимо от давности и статуса заявок. При известной перевыдаче действует `IDENTITY_CONFLICT`. С P07-02 новый аккаунт проходит правила Б2/Б3/Б4, включая проверку порога неактивности. Доступ через действующую прежнюю привязку регулируется Б1 |
| **D44** | **утверждено** | `channel_endpoints` создаёт сервис приёма лениво при первом обращении от неизвестного аккаунта. Запись выполняется в транзакции после проверки доказательства и блокировки номера |
| **D45** | **утверждено** | Кандидатами на продолжение истории (Б2) считаются только держатели **открытого** периода номера. Закрытые периоды `SUPERSEDED`/`ADMIN` исключены: иначе новый держатель старого номера получил бы историю прежнего владельца. Цена — возврат на прежний номер после смены не восстанавливает историю автоматически |
| **D46** | **утверждено** | Исход `B3`/`UNKNOWN_ACTIVITY` — законный результат, а не ошибка: `activity_at` и вычисляемый `threshold_at` пусты, поскольку исходной даты нет. Журнал сохраняет применённые число месяцев и редакцию настройки |
| **D47** | **утверждено** | Повторная смена номера на том же endpoint разрешена: уникальный индекс «одно продолжение на endpoint» снят, вместо него обычный индекс по `(endpoint_id, decided_at)`. Ограничение одной активной привязки уже держит `endpoint_bindings_active_endpoint_key` |
| **D48** | **утверждено** | При обращении по коду заявка создаётся **до** погашения кода: `intake_call_codes.request_id` — внешний ключ на существующую заявку. Код блокируется до создания и гасится после, всё в одной транзакции. Для этого `submitStaff` получает внутренний вариант `submitStaffInTransaction` |
| **D49** | **утверждено** | Отметка контакта имеет три состояния: `MANAGER_ENTERED_UNVERIFIED`, `MANAGER_CONFIRMED_CALLBACK` (требует `call_ref`) и `CLIENT_CONFIRMED` (только `source='CHANNEL'` с `proof_id`). Менеджер не может поставить `CLIENT_CONFIRMED` |
| **D50** | **утверждено** | После перевыдачи номера членство в группе **не наследуется**: новый держатель получает новую идентичность. Восстановление — только новое приглашение, а не совпадение номера |
| **D51** | **утверждено** | Ключ попытки доставки — `(correlation_id, attempt_kind, endpoint_id, purpose)`. Исход хранится отдельно для каждого получателя и назначения; иначе часть получателей не получила бы сообщение, а исходы затирали бы друг друга |
| **D52** | **утверждено** | Обратный звонок и письменное обращение — разные виды задачи и не блокируют друг друга: уникальность открытой задачи считается по `(identity_id, kind)` |
| **D53** | **утверждено** | На один live-запуск допускается не более одного обычного результата (`PASS`/`FAIL`); отзыв — отдельная строка |
| **D54** | **утверждено** | Live-свидетельство фиксирует версию учётных данных. Публикация требует совпадения версии конфигурации, ключа и протокола с текущими; после ротации нужен новый прогон |
| **D55** | **утверждено** | Доказательство номера извлекается **до** записи в inbox и сохраняется зашифрованным вместе с событием: после ACK сырое тело недоступно, и без этого событие нечем обработать после перезапуска |
| **D56** | **утверждено** | Вход в группу — **только по ссылке-токену**; кода входа не существует. Приглашающий видит факт «номер уже в этой группе» и получает отказ без создания приглашения — это не раскрытие, потому что он и так видит состав группы. Для неизвестного номера и приглашения в новую группу ответ остаётся нейтральным |
| **D57** | **утверждено** | Факт перевыдачи номера читается по `phone_identity_numbers.ended_reason='REISSUED'`, а не по `number_reissue_events`: таблица событий создаётся только в 032 и содержит другие колонки. Первый срез не зависит от будущей миграции. P07-02 при перевыдаче обязан закрыть период **и** записать событие в одной транзакции |
| **D58** | **утверждено** | Отзыв приглашения в существующую группу — любой действующий участник (D30); отзыв приглашения в **новую** группу — только инициатор, потому что группы и её участников ещё нет |
| **D59** | **утверждено** | Ключ сверки доставки обязан совпадать по составу с ключом попытки в БД: `correlation_id + attempt_kind + endpoint_id + purpose`. Иначе две доставки одного события разным получателям получают один ключ и уточнение адресует не то сообщение |
| **D60** | **утверждено** | Inbox сохраняет не только вид связи номера, но и её поля: для Telegram — `contact_user_id` и `from_id`, для MAX Mini App — `user_id`. Без них проверка «номер принадлежит отправителю» после перезапуска невозможна |
| **D61** | **утверждено** | Свежесть доказательства проверяется **один раз, при приёме**, и записывается вердиктом. При обработке вердикт используется, а не пересчитывается: доказательство, свежее при приёме, обрабатывается даже с задержкой |
| **D62** | **утверждено** | Подтверждение контакта менеджером привязано к ревизии контакта и потребляется атомарно: одно подтверждение на ревизию, повтор идемпотентен, устаревшая ревизия отвергается |
| **D63** | **утверждено** | Guard происхождения заявки сверяет `proof.number_digest` с **открытым** периодом владения исходной идентичности. Без этой проверки заявка на номер A могла ссылаться на доказательство номера B при совпадении всех остальных звеньев |
| **D64** | **утверждено** | Связь сообщения с задачей менеджера хранится в отдельной таблице `request_message_tasks`, а не колонкой: задача может собрать несколько сообщений, сообщение может породить новую задачу после закрытия прежней (уточнено для 05b в [D99](DECISIONS.md#уточнения-d98d99-от-03122026): в 05b отдельная команда переоткрытия не вводится, структура таблицы сохраняется на будущее) |
| **D65** | **утверждено** | Текст подтверждённого обращения сохраняется в inbox зашифрованным **до** ACK, иначе падение процесса теряет обращение. Текст неподтверждённого обращения не сохраняется: бот сначала предлагает подтвердить номер |
| **D66** | **утверждено** | Запрет `TRUNCATE` на evidence-таблицах реализуется statement-триггером: строковый `FOR EACH ROW` на `TRUNCATE` не срабатывает, поэтому прежняя формулировка запрета была невыполнимой |
| **D67** | **утверждено** | Результат проверки обязан принадлежать своему прогону: составной внешний ключ `(run_id, connection_id, environment, версии)` не даёт записать свидетельство с чужим подключением или чужой версией ключа |
| **D68** | **утверждено** | Таблица `channel_inbox` создаётся миграцией **044**. Контракт адаптеров ссылался на неё и добавлял в неё колонки, но самой таблицы не было ни в одной миграции: шаг «записать событие в inbox» было некуда выполнить |
| **D69** | **утверждено** | Скан персональных данных для черновика А1.2 — **отдельная** функция с узким списком (`phone`/`name`/`contact`). Действующий `rejectPersonalFields` P05 запрещает шире, включая `address`, и менять его нельзя: это ослабило бы защиту P05 и сломало его регрессии |
| **D70** | **утверждено** | Записи справочника, заведённые системой, не требуют проверяющего: `reviewed_by` допускает `NULL` только при `source_ref LIKE 'system:%'`. Миграция 029 сама создаёт метки источника каналов, ручной шаг развёртывания не нужен |
| **D71** | **утверждено 02.12.2026** | Очередь А1.2: отдельная capability `requests.preliminary.read` (scope CITY) действует **автоматически** для всех менеджеров в пределах их действующих административных городов; отдельное ручное делегирование и персональная выдача не требуются. Все предварительные обращения «Я сам позвоню» образуют **единую очередь города**: полный список доступен всем менеджерам этого города. Заявки `WAITING_TELEGRAM_LINK`/`WAITING_CHANNEL_LINK` в эту очередь **не входят** — это отдельный процесс привязки канала. Список остаётся **минимальной проекцией**; полные данные обращения раскрываются только при сопоставлении по действующему коду после успешной проверки городской авторизации и аудита. Конвертация в заявку **дополнительно** требует `requests.create` и штатной проверки города |
| **D72** | **утверждено 02.12.2026** | Очередь А1.2 открывается менеджеру по **одному** городскому `requests.preliminary.read`: `requests.read` не требуется. Для очереди вводится отдельный путь авторизации без неявного `requests.read` и без receipt-семантики записи; конвертация требует `requests.create`, но не `requests.read`. Существующие P05-команды сохраняют прежний путь |
| **D73** | **утверждено 02.12.2026** | Подключение бота к телефонной заявке выполняется **отдельной** командой `BindPhoneRequestEndpoint` (актор `C`). Имя `BindAdditionalRequestEndpoint` не переиспользуется: оно остаётся поздней командой `F+CLAIMANT` для будущих дополнительных endpoint’ов (P07-04) |
| **D74** | **утверждено 02.12.2026** | Привязка А3 сама создаёт канальное согласие на обработку через `recordChannelConsent` с актуальной версией документа, как А1; отдельное предварительное согласие клиента не требуется |
| **D75** | **утверждено 02.12.2026** | Если клиент впервые подключает бота к телефонной заявке и его номер системе неизвестен, привязка **создаёт новую историю**: идентичность, открытый период и происхождение заявки. Ограничения «только для клиентов с историей» нет. Исходы резолвера определяет полная матрица [P07-02 §3.2–3.6](P07-02-CONTRACT.md#32-б1-новая-принадлежность-и-б2), а не иллюстрация |
| **D76** | **утверждено 02.12.2026** | Если номер уже известен, привязка А3 действует по общим правилам P07-02: `EXISTING`/`CONTINUED` при открытом периоде **или** действующей изолированной привязке этого endpoint (Б1), `ISOLATED` при пороге неактивности, перевыдаче или конфликте (§3.3–3.5). `ISOLATED` — законный исход, а не отказ. `CREATED` допустим и при известном, но закрытом (`SUPERSEDED`/`ADMIN`) номере без признака перевыдачи |

**Уточнение Б4 от 01.12.2026.** Менеджер своего города фиксирует перевыдачу после обращения нового владельца и ручной проверки. Платформенное подтверждение номера устанавливает контроль новым аккаунтом. Результат ручной проверки устанавливает основание перевыдачи. Транзакция сохраняет проверенное основание, разделяет принадлежность и отзывает прежний доступ по [P07-02](P07-02-CONTRACT.md#34-б4--известная-перевыдача).

---

## 1. Модель идентичности

### 1.1. Инварианты

1. **Идентичность номера стабильна.** `phone_identities.id` не меняется при смене номера, группы или платформы.
2. **Номер не глобальный ключ.** Одно и то же значение номера может последовательно принадлежать разным идентичностям (повторная выдача, Б4). Уникальность контролируется не по номеру, а по *открытому периоду владения*.
3. **Разделены пять сущностей:** платформенный endpoint, доказательство номера, привязка endpoint↔идентичность, принадлежность заявки истории, право на сообщение. Ни одна не выводится из другой.
4. **Активная привязка одна на endpoint.** У идентичности может быть несколько активных привязок (несколько платформ).
5. **Происхождение заявки неизменно.** `request_channel_origins` пишется один раз при создании А2 либо при первом успешном подключении канала к уже созданной заявке А1/А3 и сохраняется неизменным; отзыв доступа меняет состояние привязки, но не происхождение.

### 1.2. Таблицы

Схема `foundation`. Все таблицы append-only либо с ограниченным управляемым переходом состояния; `UPDATE`/`DELETE` запрещены триггерами, кроме явно названных колонок.

**Классы изменяемости.** Формулировка «append-only» ниже не означает, что состояние неизменно навсегда: часть таблиц имеет ровно один разрешённый переход, и это зафиксировано явно.

| Класс | Таблицы | Разрешено |
|---|---|---|
| Полностью неизменяемые | `channel_proofs` (кроме `state`/`consumed_by_request_id`), `request_channel_origins`, `request_call_policies`, `consent_records` (обе ветви) | Только `INSERT` |
| Один переход состояния | `channel_proofs`: `FRESH→CONSUMED`, `FRESH→EXPIRED`; `endpoint_bindings`: `ACTIVE→REVOKED` (проставляет `revoked_at`/`revoke_reason`); `phone_identity_numbers`: `valid_to` из `NULL` в значение ровно один раз | Только указанный переход; повторный запрещён триггером |
| Монотонная метрика | `identity_activity` | Только `GREATEST` |
| Монотонное «последнее появление» | `channel_endpoints.last_seen_at` | Только вперёд |

#### `foundation.channel_connections`

Настроенное подключение бота/сообщества. Отличается от `channels.connections` P07-ADM: здесь только то, что нужно ядру для проверки происхождения.

```sql
CREATE TABLE foundation.channel_connections (
    id                    uuid PRIMARY KEY,
    provider              varchar(8)  NOT NULL,
    external_connection_id varchar(160) NOT NULL,
    environment           varchar(16) NOT NULL,
    state                 varchar(16) NOT NULL DEFAULT 'ACTIVE',
    created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT channel_connections_provider_check CHECK (provider IN ('TG','VK','MAX')),
    CONSTRAINT channel_connections_environment_check CHECK (environment IN ('SYNTHETIC','LIVE')),
    CONSTRAINT channel_connections_state_check CHECK (state IN ('ACTIVE','SUSPENDED')),
    CONSTRAINT channel_connections_identity_key UNIQUE (provider, external_connection_id, environment)
);
```

Чтение допуска и изменение `channel_connections.state` сериализуются транзакционной advisory-блокировкой одного ключа подключения. В 025 определить общий ключ из UUID подключения в отдельном пространстве, отличном от ключей номера и команды. Оформление и чтение берут его в разделяемом режиме до блокировок endpoint, привязки и номера, затем читают состояние. Изменение состояния берёт тот же ключ в исключительном режиме до записи. Проверка и использование допуска выполняются в одной транзакции `READ COMMITTED`. Роль приёма читает `channel_connections` обычным `SELECT` в пределах колоночных прав и не получает `UPDATE` ради блокировки.

#### `foundation.channel_endpoints`

Платформенный аккаунт: `provider + connection + subject`. Это identity платформы, не разрешение писать и не владение заявкой.

```sql
CREATE TABLE foundation.channel_endpoints (
    id             uuid PRIMARY KEY,
    connection_id  uuid NOT NULL,
    subject        varchar(160) NOT NULL,
    first_seen_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_seen_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
    state          varchar(16) NOT NULL DEFAULT 'ACTIVE',
    CONSTRAINT channel_endpoints_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_endpoints_subject_key UNIQUE (connection_id, subject),
    -- Строже типа намеренно: пустой subject или subject длиннее колонки — дефект
    -- нормализации в адаптере, и отказ здесь сохраняет однозначность «одного
    -- аккаунта платформы».
    CONSTRAINT channel_endpoints_subject_check CHECK (length(subject) BETWEEN 1 AND 160),
    CONSTRAINT channel_endpoints_state_check CHECK (state IN ('ACTIVE','REVOKED'))
);
```

`subject` — неизменяемый ID аккаунта платформы, приведённый адаптером к строке. Числовые ID (Telegram) передаются десятичной строкой, никогда не JavaScript `number`.

#### `foundation.phone_identities`

```sql
CREATE TABLE foundation.phone_identities (
    id         uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
```

#### `foundation.phone_identity_numbers`

Периоды владения номером. Именно здесь сериализуется «первое обращение по номеру».

```sql
CREATE TABLE foundation.phone_identity_numbers (
    id             uuid PRIMARY KEY,
    identity_id    uuid NOT NULL,
    number_digest  bytea NOT NULL,
    digest_key_id  varchar(64) NOT NULL,
    number_key_id  varchar(64) NOT NULL,
    number_nonce   bytea NOT NULL,
    number_cipher  bytea NOT NULL,
    number_tag     bytea NOT NULL,
    aad_context    varchar(128) NOT NULL,
    valid_from     timestamptz NOT NULL DEFAULT clock_timestamp(),
    valid_to       timestamptz,
    ended_reason   varchar(24),
    CONSTRAINT phone_identity_numbers_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- Размеры заданы алгоритмом, а не предпочтением: 32-байтовый HMAC-SHA256
    -- (ключ поиска), 12-байтовый nonce AES-GCM и 16-байтовый тег. Строка другой
    -- длины не могла прийти из шифра и сломала бы расшифровку при чтении, а не
    -- при записи.
    CONSTRAINT phone_identity_numbers_digest_check CHECK (octet_length(number_digest) = 32),
    CONSTRAINT phone_identity_numbers_digest_key_check CHECK (length(digest_key_id) BETWEEN 4 AND 64),
    CONSTRAINT phone_identity_numbers_nonce_check CHECK (octet_length(number_nonce) = 12),
    CONSTRAINT phone_identity_numbers_tag_check CHECK (octet_length(number_tag) = 16),
    CONSTRAINT phone_identity_numbers_ended_check CHECK (
        (valid_to IS NULL AND ended_reason IS NULL) OR (valid_to IS NOT NULL AND ended_reason IS NOT NULL)),
    CONSTRAINT phone_identity_numbers_ended_reason_check CHECK (
        ended_reason IS NULL OR ended_reason IN ('SUPERSEDED','REISSUED','ADMIN'))
);

-- Один открытый период на идентичность.
CREATE UNIQUE INDEX phone_identity_numbers_open_identity_key
    ON foundation.phone_identity_numbers(identity_id) WHERE valid_to IS NULL;
-- Один открытый период на значение номера: сериализует первое обращение.
CREATE UNIQUE INDEX phone_identity_numbers_open_number_key
    ON foundation.phone_identity_numbers(number_digest) WHERE valid_to IS NULL;
```

`number_digest` — HMAC-SHA256 по нормализованному E.164 в пространстве `p07-number-v1` + environment. Совпадение значения номера проверяется только по digest, открытый номер читается лишь при выданном праве.

`digest_key_id` обязателен: digest зависит от ключа, и без него ротация ключа сделала бы все прошлые номера ненаходимыми, а восстановление — невозможным. Поиск открытого периода выполняется по `(digest_key_id, number_digest)`, поэтому после ротации старые периоды остаются находимыми своим ключом; ключи хранятся в ring, а не в БД. Пространство имён digest — `IDEMPOTENCY_HMAC`-совместимый ключ назначения `PAYLOAD_KEK` не подходит: используется отдельный `KeyPurpose='NUMBER_DIGEST'`.

**Инвариант Б4.** Повторная выдача не изменяет старую строку: она закрывается (`valid_to`, `ended_reason='REISSUED'`), а для нового владельца создаётся новая идентичность и новый открытый период. Частичный уникальный индекс `phone_identity_numbers_open_number_key` делает одновременное открытие двух периодов на одно значение невозможным.

**Занятый номер при первом обращении в изолированном P07-01 (D43).** Индекс разрешает только один открытый период на значение. Дальше три случая:

| Случай | Условие | Результат |
|---|---|---|
| Новый номер | открытого периода нет, перевыдачи не было | новая идентичность и новый период |
| Свой номер с нового аккаунта | открытый период есть, перевыдачи не было | привязка к **существующей** идентичности; история по режиму канала |
| Номер перевыдан | есть закрытый период с `ended_reason='REISSUED'` | `IDENTITY_CONFLICT`; ни идентичности, ни периода, ни привязки |

После внедрения P07-02 любое новое связывание с существующей историей, включая вход через оформление заявки, использует одно решение Б2/Б3/Б4. Изолированная Б3-история сохраняется по правилам P07-02. Синтетическая приёмка 01 использует свою БД, поэтому её упрощённые привязки не переходят в live. В P07-02 сценарий с известной перевыдачей изолирует прежнюю историю и допускает обслуживание подтверждённого нового владельца по открытой новой принадлежности.

В изолированном первом срезе новая история создаётся с открытым периодом владения. P07-02 добавляет отдельное обслуживание Б3 без второго открытого периода для того же номера. Новый период при Б4 открывается после документированной перевыдачи и закрытия прежнего периода.

#### `foundation.endpoint_bindings`

Связь платформенного endpoint с идентичностью номера.

```sql
CREATE TABLE foundation.endpoint_bindings (
    id             uuid PRIMARY KEY,
    endpoint_id    uuid NOT NULL,
    identity_id    uuid NOT NULL,
    binding_version integer NOT NULL DEFAULT 1,
    state          varchar(16) NOT NULL DEFAULT 'ACTIVE',
    bound_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at     timestamptz,
    revoke_reason  varchar(24),
    CONSTRAINT endpoint_bindings_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT endpoint_bindings_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT endpoint_bindings_state_check CHECK (state IN ('ACTIVE','REVOKED')),
    CONSTRAINT endpoint_bindings_revoke_check CHECK (
        (state = 'ACTIVE' AND revoked_at IS NULL AND revoke_reason IS NULL)
        OR (state = 'REVOKED' AND revoked_at IS NOT NULL AND revoke_reason IS NOT NULL))
);

CREATE UNIQUE INDEX endpoint_bindings_active_endpoint_key
    ON foundation.endpoint_bindings(endpoint_id) WHERE state = 'ACTIVE';
```

Активная привязка одна на endpoint; на идентичность — сколько угодно.

#### `foundation.channel_proofs`

Доказательство подтверждения номера средствами платформы. Сырое платформенное сообщение не хранится: только digest и безопасные метаданные.

```sql
CREATE TABLE foundation.channel_proofs (
    id             uuid PRIMARY KEY,
    connection_id  uuid NOT NULL,
    endpoint_id    uuid NOT NULL,
    method         varchar(32) NOT NULL,
    number_digest  bytea NOT NULL,
    payload_sha256 varchar(64) NOT NULL,
    sender_link_kind varchar(24) NOT NULL,
    issued_at      timestamptz NOT NULL,
    received_at    timestamptz NOT NULL,
    valid_until    timestamptz NOT NULL,
    state          varchar(16) NOT NULL DEFAULT 'FRESH',
    consumed_by_request_id uuid,
    CONSTRAINT channel_proofs_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proofs_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT channel_proofs_method_check CHECK (method IN
        ('TG_CONTACT_REQUEST','MAX_BOT_CONTACT','MAX_MINIAPP_CONTACT','VK_MINIAPP_CONTACT','SYNTHETIC_TEST')),
    -- VK-метод зарезервирован схемой, но не принимается: см. §2.5.
    CONSTRAINT channel_proofs_vk_disabled_check CHECK (method <> 'VK_MINIAPP_CONTACT'),
    CONSTRAINT channel_proofs_digest_check CHECK (octet_length(number_digest) = 32),
    CONSTRAINT channel_proofs_sha_check CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT channel_proofs_admission_window_check CHECK (
        issued_at <= received_at AND received_at <= valid_until AND issued_at < valid_until),
    -- Связь номера с отправителем обязательна: без неё доказательства нет (§2.4).
    CONSTRAINT channel_proofs_sender_link_check CHECK (
        (method='TG_CONTACT_REQUEST'  AND sender_link_kind='TG_USER_ID_MATCH')
     OR (method='MAX_BOT_CONTACT'     AND sender_link_kind='MAX_BOT_HMAC')
     OR (method='MAX_MINIAPP_CONTACT' AND sender_link_kind='MAX_MINIAPP_HMAC')
     OR (method='SYNTHETIC_TEST'      AND sender_link_kind='SYNTHETIC')),
    CONSTRAINT channel_proofs_state_check CHECK (state IN ('FRESH','CONSUMED','EXPIRED')),
    CONSTRAINT channel_proofs_consumed_check CHECK (
        (state = 'CONSUMED') = (consumed_by_request_id IS NOT NULL))
);
```

`method='SYNTHETIC_TEST'` разрешён только в композиции `environment='SYNTHETIC'` и отклоняется триггером в `LIVE`.

**Однократность относится к событию, а не к строке.** Прежняя редакция защищала от повтора только состояние строки (`FRESH→CONSUMED`), но повторная доставка того же платформенного события создавала **новую** строку доказательства: у неё новый `id`, состояние `FRESH`, и она снова годилась для создания заявки. Одного `state` для этого мало.

```sql
-- Одно доказательство на одно платформенное событие.
CREATE UNIQUE INDEX channel_proofs_event_key
    ON foundation.channel_proofs(connection_id, endpoint_id, payload_sha256);
```

Правило: если событие доставлено повторно, вставка конфликтует по этому индексу. Обработчик читает существующую строку и работает с ней, а не создаёт новую. `CONSUMED` у неё означает «это доказательство уже израсходовано» → `CHANNEL_PROOF_REQUIRED` по правилу R5.

`payload_sha256` — digest сырого события, поэтому два разных события одного пользователя с одинаковым номером дают разные digest и по-прежнему создают две независимые строки. Индекс не мешает законным повторным обращениям, он запрещает именно переиспользование одного события.

#### `foundation.identity_activity`

```sql
CREATE TABLE foundation.identity_activity (
    identity_id          uuid PRIMARY KEY,
    last_qualified_at    timestamptz NOT NULL,
    CONSTRAINT identity_activity_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
```

Монотонная отметка; `UPDATE ... SET last_qualified_at = GREATEST(last_qualified_at, $2)` — единственная разрешённая операция.

#### `foundation.request_channel_origins`

Происхождение заявки, созданной клиентским каналом. Одна строка на заявку, неизменяемая.

```sql
CREATE TABLE foundation.request_channel_origins (
    request_id     uuid PRIMARY KEY,
    provider       varchar(8) NOT NULL,
    connection_id  uuid NOT NULL,
    endpoint_id    uuid NOT NULL,
    identity_id    uuid NOT NULL,
    proof_id       uuid NOT NULL,
    consent_id     uuid NOT NULL,
    binding_id     uuid NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_channel_origins_request_fkey FOREIGN KEY (request_id)
        REFERENCES foundation.requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_provider_check CHECK (provider IN ('TG','VK','MAX')),
    CONSTRAINT request_channel_origins_connection_fkey FOREIGN KEY (connection_id)
        REFERENCES foundation.channel_connections(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_endpoint_fkey FOREIGN KEY (endpoint_id)
        REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_identity_fkey FOREIGN KEY (identity_id)
        REFERENCES foundation.phone_identities(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_proof_fkey FOREIGN KEY (proof_id)
        REFERENCES foundation.channel_proofs(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_consent_fkey FOREIGN KEY (consent_id)
        REFERENCES foundation.consent_records(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_channel_origins_binding_fkey FOREIGN KEY (binding_id)
        REFERENCES foundation.endpoint_bindings(id) ON DELETE RESTRICT ON UPDATE RESTRICT
);
```

`identity_id` здесь — **исходная принадлежность заявки**. Она не пересчитывается при объединении групп и не меняется при отзыве доступа; именно по ней P06 и клиентская история выбирают заявки.

---

## 2. Доказательство номера

### 2.1. Доверенная граница

Единственный источник доказательства — адаптер, который:
1. аутентифицирует платформенное событие (подпись webhook, секрет сообщества, Mini App подпись);
2. нормализует вход в `provider + connection + subject`;
3. передаёт `payloadSha256` сырого события и `method`.

Пользовательский ввод, телефон из CRM, номер из тела HTTP и тестовое доказательство вне `environment='SYNTHETIC'` доказательством не являются и отклоняются с `CHANNEL_PROOF_REQUIRED`.

### 2.2. Проверка

```ts
export type ChannelProofMethod =
  | 'TG_CONTACT_REQUEST'   // разрешён
  | 'MAX_BOT_CONTACT'      // разрешён
  | 'MAX_MINIAPP_CONTACT'  // разрешён
  | 'VK_MINIAPP_CONTACT'   // ЗАРЕЗЕРВИРОВАН, не принимается (см. §2.5)
  | 'SYNTHETIC_TEST';      // только environment='SYNTHETIC'

export interface ChannelProof {
  readonly provider: 'TG' | 'VK' | 'MAX';
  readonly connectionId: string;
  readonly subject: string;
  readonly method: ChannelProofMethod;
  readonly number: string;          // E.164, нормализован адаптером
  readonly payloadSha256: string;   // 64 hex
  readonly issuedAt: string;        // ISO-8601 UTC
  readonly admission: Readonly<{ receivedAt: string; validUntil: string; fresh: boolean }>;
  /** Подтверждение связи номера с отправителем. Обязательно, см. §2.4. */
  readonly senderLink: SenderLinkEvidence;
}

/** Доказательство, что номер принадлежит именно отправителю, а не переслан третьим лицом. */
export type SenderLinkEvidence =
  | { readonly kind: 'TG_USER_ID_MATCH'; readonly contactUserId: string; readonly fromId: string }
  | { readonly kind: 'MAX_BOT_HMAC'; readonly hmacVerified: true }
  | { readonly kind: 'MAX_MINIAPP_HMAC'; readonly hmacVerified: true; readonly userId: string }
  | { readonly kind: 'SYNTHETIC'; readonly synthetic: true };
```

Сервер приёма принимает решение о свежести до ACK. Доменный сервис проверяет доказательство из доверенного порта, а БД проверяет согласованность сохранённых дат и однократное потребление:

| Проверка | Отказ |
|---|---|
| `method` допустим для `provider` и не зарезервирован | `CHANNEL_PROOF_REQUIRED` |
| `senderLink.kind` соответствует `method` | `CHANNEL_PROOF_REQUIRED` |
| `environment='SYNTHETIC'` обязателен для `SYNTHETIC_TEST` | `CHANNEL_PROOF_REQUIRED` |
| Вердикт приёма `admission.fresh=true` и `issuedAt <= receivedAt <= validUntil` (D10/D61) | `CHANNEL_PROOF_STALE` |
| Подключение в состоянии `ACTIVE` | `CHANNEL_NOT_READY` |
| Endpoint принадлежит этому подключению | `CHANNEL_PROOF_REQUIRED` |
| `number` нормализуется в E.164 | `INVALID_REQUEST` |

Срок свежести — 15 минут по умолчанию (решение D10). До P07-06a значение живёт в конфиге композиции (`P07_PROOF_TTL_SECONDS`, по умолчанию `900`); начиная с P07-06a источник — текущая версия настроек каналов (`proof_ttl_minutes`, 5–60, D91, [контракт 06 §4.5](P07-06-CONTRACT.md#45-настройки-каналов-d90-d91-d95)), изменение действует только для новых вердиктов. Жёстко зашивать значение в код запрещено: срок меняется без релиза.

`receivedAt` берётся из серверных часов на входе. `validUntil = issuedAt + proofTtl` фиксируется с той же версией политики приёма. Повторная доставка и обработка после ACK используют сохранённый результат. В P07-01 синтетический порт формирует такой же вердикт с управляемыми часами приёма. Данные команды клиента не могут задавать `admission`. `valid_until` ограничивает момент первичного приёма: очередь и доменная транзакция не сравнивают его с текущими часами. Сроки отдельных challenge, отзыв привязки и расход доказательства проверяются по их собственным правилам.

**Это наша политика, а не требование платформы.** Ни Telegram, ни VK, ни MAX не публикуют срок годности подтверждения контакта. 15 минут — решение владельца, принятое как компромисс между удобством заполнения формы и окном подмены.

### 2.3. Связь доказательства с аккаунтом

Доказательство без проверяемой связи с отправителем недостаточно. Поэтому `channel_proofs.endpoint_id` заполняется только из аутентифицированного контекста события; адаптер не может передать чужой `endpoint_id`.

Отдельно от этого проверяется `senderLink`: endpoint говорит, **кто** прислал событие, `senderLink` — что **номер принадлежит этому же человеку**. Одно без другого доказательством не является.

### 2.4. Требование связи номера с отправителем (проверено 30.11.2026)

Факты по платформам подтверждены по официальной документации. Ниже — что из этого следует для кода.

**Telegram.** `KeyboardButton.request_contact: true` доступен только в приватном чате. В ответ приходит объект `Contact` с `phone_number`, `first_name` и **опциональным** `user_id`. Документация не гарантирует наличие `user_id` в каждом клиенте.

Отсюда правило, которое нельзя ослаблять:

| `contact.user_id` | Относительно `message.from.id` | Решение |
|---|---|---|
| присутствует | равен | Доказательство. `senderLink.kind='TG_USER_ID_MATCH'` |
| присутствует | не равен | Отказ: переслан чужой контакт. `CHANNEL_PROOF_REQUIRED` |
| отсутствует | — | Отказ: происхождение не подтверждено. `CHANNEL_PROOF_REQUIRED` |

Нажатие кнопки запроса контакта само по себе не является доказательством. Отсутствие `user_id` **нельзя** трактовать как неявное подтверждение — именно эта трактовка и была бы дырой.

**MAX.** Оба пути дают проверяемую связь номера с профилем:

- контакт бота: сервер вычисляет `HMAC-SHA256(access_token, vcf_info)` и сравнивает с присланным `hash`. Хешируется **исходная** строка `vcf_info`, а не пересобранная из извлечённого номера; переводы строк обрабатываются ровно так, как в документации. Обычная пересылка контакта из телефонной книги `hash` не содержит и доказательством не является;
- Mini App: `window.WebApp.requestContact()` возвращает `phone`, `authDate`, `hash`. Строка для HMAC строится из `authDate`, `phone`, `userId` в алфавитном порядке, пары `key=value` через перевод строки, `phone` без ведущего `+`. `userId` берётся из проверенных launch/init data, а не из клиентского значения.

**VK.** Обычный бот сообщества номер не получает: `message_new` с `client_info` не содержит телефона, а переданный текстом номер доказательством не является. Mini App имеет `VKWebAppGetPhoneNumber` с подписью, но форма ответа расходится между источниками — см. §2.5.

### 2.5. VK Mini App: метод зарезервирован, но не принимается

`VKWebAppGetPhoneNumber` существует и возвращает номер с подписью для серверной проверки: подпись строится из App ID, секрета API приложения, User ID, имени поля `phone_number` и значения номера, проверяется на сервере.

Проблема в признаке верификации: типы `vk-bridge` объявляют `is_verified`, а в открытом изменении официального репозитория отмечено, что на Web и `m.vk.ru` возвращается `isValid`. Типы, тестовый snapshot и фактический ответ целевых клиентов нельзя считать взаимозаменяемыми.

Поэтому:

1. `VK_MINIAPP_CONTACT` **не входит** в разрешённые методы. Доказательство с этим методом отклоняется с `CHANNEL_PROOF_REQUIRED`.
2. По правилам `P07-03` и решению `D105` VK не принимает ни `А1` (привязка из F-сессии), ни `А2` (самостоятельная заявка в боте) — обе команды блокируются fail-closed с `CHANNEL_NOT_READY` / `CHANNEL_PROOF_REQUIRED` до живой проверки номера `Q22` и отдельного решения владельца.
3. Метод включается отдельным решением после воспроизводимого теста (`Q22`): собственный номер и чужой номер, на целевых клиентах, с записью версии клиента и разбором фактического ответа. Отсутствующий или неизвестный признак верификации **не** трактуется как `true`.

### 2.6. Ограничение MAX на использование номера (решение D19)

MAX прямо устанавливает: полученные номер и контакт можно использовать **только** для взаимодействия с текущим ботом или текущим Mini App.

Это не техническая деталь адаптера, а ограничение правомерности использования данных. Оно затрагивает саму конструкцию P07: идентичность номера задумана как межканальная — один номер объединяет Telegram, VK и MAX, а история доступна с любого подтверждённого аккаунта.

**Решение владельца (D19): вариант B — отдельное согласие клиента.** Клиент в MAX при первом обращении видит отдельный текст и явно разрешает использовать подтверждённый номер для доступа к истории во всех каналах. Без разрешения привязка остаётся локальной.

### 2.7. Режим привязки: межканальный, локальный, требует согласия

Привязка описывает, насколько широко номер связывает историю. Это свойство **привязки**, а не идентичности: один номер может быть межканальным в Telegram и локальным в MAX одновременно.

```sql
-- mode объявлен NOT NULL: отсутствие режима — ошибка вставки, а не «локальный по умолчанию».
ALTER TABLE foundation.endpoint_bindings ADD COLUMN cross_channel_mode varchar(24) NOT NULL;
-- На каком основании режим получен. Различает платформу, которая не ограничивает
-- использование номера (Telegram), и клиента, который дал отдельное согласие (MAX).
ALTER TABLE foundation.endpoint_bindings ADD COLUMN cross_channel_basis varchar(24);
ALTER TABLE foundation.endpoint_bindings ADD COLUMN cross_channel_consent_id uuid;
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_cross_channel_check
    CHECK (cross_channel_mode IN ('ALLOWED','CONSENT_REQUIRED','LOCAL_ONLY'));
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_cross_basis_check
    CHECK (cross_channel_basis IS NULL
        OR cross_channel_basis IN ('PLATFORM_UNRESTRICTED','CUSTOMER_CONSENT'));
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_cross_consent_fkey
    FOREIGN KEY (cross_channel_consent_id)
    REFERENCES foundation.consent_records(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Единственное правило: режим, основание и согласие согласованы и не оставляют лазеек.
-- coalesce обязателен: без него сравнение basis=NULL даёт UNKNOWN, а PostgreSQL
-- принимает UNKNOWN как «ограничение выполнено».
ALTER TABLE foundation.endpoint_bindings ADD CONSTRAINT endpoint_bindings_consent_pair_check CHECK (
    (cross_channel_mode IN ('LOCAL_ONLY','CONSENT_REQUIRED')
        AND cross_channel_basis IS NULL AND cross_channel_consent_id IS NULL)
 OR (cross_channel_mode = 'ALLOWED'
        AND coalesce(cross_channel_basis,'') = 'PLATFORM_UNRESTRICTED'
        AND cross_channel_consent_id IS NULL)
 OR (cross_channel_mode = 'ALLOWED'
        AND coalesce(cross_channel_basis,'') = 'CUSTOMER_CONSENT'
        AND cross_channel_consent_id IS NOT NULL));
```

**О `NULL` в `CHECK`.** Ограничение `CHECK` отвергает строку только при результате `FALSE`; результат `UNKNOWN` считается выполнением. Поэтому `cross_channel_basis = 'PLATFORM_UNRESTRICTED'` при пустом основании пропускало бы `ALLOWED` без основания — ровно тот дефект, который здесь закрыт. Все сравнения необязательных колонок обёрнуты в `coalesce`, а `cross_channel_mode` объявлен `NOT NULL`, поэтому `UNKNOWN` в этом ограничении невозможен ни в одной ветви.

| Канал | Режим при создании привязки | Основание `ALLOWED` | Согласие |
|---|---|---|---|
| Telegram | `ALLOWED` | `PLATFORM_UNRESTRICTED` | не требуется и запрещено |
| MAX | `CONSENT_REQUIRED` | `CUSTOMER_CONSENT` | обязательно, `CROSS_CHANNEL_IDENTITY` |
| VK | не участвует в первой версии | — | — |

Режим и основание **не имеют `DEFAULT`** и обязаны передаваться при вставке. Значение по умолчанию `LOCAL_ONLY` было дефектом: оно делало Telegram-привязку локальной, если вставка не указала режим явно, — то есть Telegram-пользователь не видел историю из других каналов, хотя таблица выше обещает обратное. Отсутствие значения теперь ловится ограничением `NOT NULL`, а не молчаливым `LOCAL_ONLY`.

Связь основания с провайдером проверяет триггер `endpoint_bindings_guard`, потому что в `CHECK` нельзя обратиться к `channel_connections`:

```sql
-- PLATFORM_UNRESTRICTED допустим только для Telegram: это единственная платформа
-- первой версии, которая не ограничивает использование подтверждённого номера.
IF NEW.cross_channel_basis = 'PLATFORM_UNRESTRICTED' THEN
    IF NOT EXISTS (SELECT FROM foundation.channel_endpoints e
        JOIN foundation.channel_connections c ON c.id = e.connection_id
        WHERE e.id = NEW.endpoint_id AND c.provider = 'TG') THEN
        RAISE EXCEPTION 'Platform-unrestricted basis only for Telegram' USING ERRCODE='23514';
    END IF;
END IF;
-- CUSTOMER_CONSENT обязан ссылаться на действующее согласие того же аккаунта.
IF NEW.cross_channel_basis = 'CUSTOMER_CONSENT' THEN
    IF NOT EXISTS (SELECT FROM foundation.consent_records c
        WHERE c.id = NEW.cross_channel_consent_id
          AND c.channel_endpoint_id = NEW.endpoint_id
          AND c.purpose = 'CROSS_CHANNEL_IDENTITY' AND c.action = 'GIVEN'
          AND NOT EXISTS (SELECT FROM foundation.consent_records r WHERE r.supersedes_id = c.id)) THEN
        RAISE EXCEPTION 'Cross-channel consent is not valid' USING ERRCODE='23514';
    END IF;
END IF;
```

### 2.8. Что видит клиент при локальной привязке

История выбирается по `request_channel_origins.identity_id`, но результат фильтруется режимом привязки:

```sql
-- Видимость заявки для клиентского чтения.
origin.identity_id = $identity
AND (
      binding.cross_channel_mode = 'ALLOWED'
   OR origin.endpoint_id = $endpoint       -- собственная заявка этого аккаунта
)
```

Правила:

1. При `ALLOWED` клиент видит всю историю идентичности — включая заявки из других каналов.
2. При `LOCAL_ONLY` и `CONSENT_REQUIRED` клиент видит только заявки, созданные его собственным аккаунтом. Чужие заявки той же идентичности не раскрываются.
3. Переход `CONSENT_REQUIRED → ALLOWED` происходит отдельной командой при получении согласия; обратный переход — при отзыве согласия. Оба перехода версионируются, потому что меняют объём доступа.
4. Отзыв согласия не удаляет заявки и не закрывает уже прочитанное; он прекращает новые чтения чужой истории.
5. Клиенту не сообщается, что у идентичности есть заявки в других каналах. При локальном режиме ответ выглядит как «история из этого канала», без намёка на остальное.

### 2.9. Порядок запроса согласия в MAX

1. Клиент запускает бота и выбирает «Новая заявка».
2. Бот показывает согласие на обработку (`REQUEST_PROCESSING`) — как в любом канале.
3. После подтверждения номера, если режим привязки `CONSENT_REQUIRED`, бот показывает **второй, отдельный** экран: «Разрешить использовать этот номер для доступа к вашим заявкам в других каналах FixLevelUp?».
4. Ответ «да» создаёт согласие `CROSS_CHANNEL_IDENTITY` и переводит привязку в `ALLOWED`.
5. Ответ «нет» оставляет привязку в `LOCAL_ONLY`. Заявка создаётся нормально, клиент продолжает работу в MAX.
6. Отказ не блокирует оформление и не требует повторного запроса при следующей заявке. Повторное предложение — только по явному действию клиента в профиле.

Текст обоих согласий — отдельные документы `CONSENT_FORM` с разными `purpose`. Требуется провижининг: новая запись в `legal_documents` и её первая версия.

---

## 3. Согласие (решение D4)

### 3.0. Два разных согласия

Различаются два согласия, и их нельзя путать:

| Согласие | На что | Когда запрашивается |
|---|---|---|
| `REQUEST_PROCESSING` | Обработка данных для конкретной заявки | Всегда, до передачи адреса и описания |
| `CROSS_CHANNEL_IDENTITY` | Использование номера для доступа к истории **во всех каналах** | Только если канал ограничивает использование номера (сейчас — MAX), и только один раз на привязку |

Второе нужно из-за ограничения MAX (D19). Оно **не** требуется для Telegram: там платформа не ограничивает использование подтверждённого номера.

Согласие на обработку заявки не заменяет согласие на межканальную идентичность и наоборот. Клиент может оформить заявку в MAX, не разрешая межканальный доступ: заявка создастся, но история останется в пределах MAX-аккаунта.

### 3.1. Одна таблица, два вида привязки

`consent_records` расширяется, а не дублируется. Инвариант «у согласия всегда есть владелец» сохраняется: строка обязана иметь **либо** веб-сессию, **либо** аккаунт мессенджера. Третьего состояния нет.

```sql
-- Миграция 026
ALTER TABLE foundation.consent_records ALTER COLUMN session_id DROP NOT NULL;
ALTER TABLE foundation.consent_records ADD COLUMN channel_endpoint_id uuid;
ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_channel_endpoint_fkey
    FOREIGN KEY (channel_endpoint_id)
    REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE foundation.consent_records DROP CONSTRAINT consent_records_source_check;
ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_source_check
    CHECK (source IN ('FORM','CHANNEL'));

ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_owner_exactly_one_check CHECK (
    (source = 'FORM'    AND session_id IS NOT NULL AND channel_endpoint_id IS NULL)
 OR (source = 'CHANNEL' AND channel_endpoint_id IS NOT NULL AND session_id IS NULL));

-- Уникальность доказательства остаётся в пространстве своего владельца.
-- Существующий индекс НЕ пересоздаётся: readiness P05 сверяет его точное определение
-- (CREATE UNIQUE INDEX ... USING btree (session_id, evidence_ref)) и упадёт на частичном.
-- Пересоздание не требуется: NULL в session_id не конфликтуют между собой,
-- поэтому канальные строки не мешают индексу веб-ветви.
CREATE UNIQUE INDEX consent_records_channel_evidence_key
    ON foundation.consent_records(channel_endpoint_id, evidence_ref) WHERE channel_endpoint_id IS NOT NULL;
```

**Индекс веб-согласий остаётся нетронутым.** Здесь была ошибка предыдущей редакции: она пересоздавала `consent_records_session_evidence_key` как частичный `WHERE session_id IS NOT NULL`. Это ломало две вещи сразу:

1. **Readiness P05** сверяет точное определение индекса по каталогу ([legacy-readiness.ts:121](../apps/api/src/infrastructure/database/legacy-readiness.ts#L121)) и на частичном индексе не находит совпадения — стенд объявляет схему неготовой.
2. **`ON CONFLICT`** в P05-пути начинает требовать повторения предиката, чего существующий код не делает.

Пересоздавать индекс не нужно и по существу: PostgreSQL считает `NULL` значения различными, поэтому строки канальной ветви (`session_id IS NULL`) не участвуют в уникальности веб-индекса. Достаточно добавить отдельный частичный индекс для канальной ветви.

### 3.1.1. Что именно проверяет стенд

| Проверка | Объект | Ожидание после 026 |
|---|---|---|
| Readiness P05 | `consent_records_session_evidence_key` | определение **не изменилось** — индекс не пересоздавался |
| Readiness P05 | `consent_records` CHECK `source` | расширен до `FORM`/`CHANNEL`; проверка P05 требует наличия `'FORM'`, а не точного равенства списка, поэтому проходит |
| Новый профиль `P07` | `consent_records_owner_exactly_one_check`, `consent_records_channel_evidence_key` | обязаны существовать; отсутствие — провал профиля |
| Новый профиль `P07` | `session_id` nullable | обязано быть `YES` в `information_schema.columns` |

Профиль `P07` явно описывает эти четыре пункта. Он не заявляет «схема правильная вообще», а проверяет конкретный список объектов с ожидаемыми свойствами — в том числе то, что индекс веб-согласий сохранил исходное определение.

### 3.2. Назначение `CROSS_CHANNEL_IDENTITY`

Второй вид согласия — разрешение использовать подтверждённый номер для доступа к истории в других каналах (D19, ветка MAX). Он закладывается в схему **сейчас**, хотя используется позже: миграция на живой базе дороже, чем заранее объявленное значение перечисления.

```sql
-- Миграция 026: новое назначение в трёх таблицах справочника.
ALTER TABLE foundation.legal_documents DROP CONSTRAINT legal_documents_purpose_check;
ALTER TABLE foundation.legal_documents ADD CONSTRAINT legal_documents_purpose_check
    CHECK (purpose IN ('REQUEST_PROCESSING','ADDRESS_COVERAGE','MARKETING','CROSS_CHANNEL_IDENTITY'));
ALTER TABLE foundation.legal_document_versions DROP CONSTRAINT legal_document_versions_purpose_check;
ALTER TABLE foundation.legal_document_versions ADD CONSTRAINT legal_document_versions_purpose_check
    CHECK (purpose IN ('REQUEST_PROCESSING','ADDRESS_COVERAGE','MARKETING','CROSS_CHANNEL_IDENTITY'));
ALTER TABLE foundation.consent_records DROP CONSTRAINT consent_records_purpose_check;
ALTER TABLE foundation.consent_records ADD CONSTRAINT consent_records_purpose_check
    CHECK (purpose IN ('REQUEST_PROCESSING','ADDRESS_COVERAGE','MARKETING','CROSS_CHANNEL_IDENTITY'));
```

**Границы объёма миграции 026.** Чтобы не осталось двусмысленности:

| Что | В 026 | Комментарий |
|---|---|---|
| Значение `CROSS_CHANNEL_IDENTITY` в перечислениях | **да** | иначе ветку MAX нельзя включить без новой миграции |
| Текст документа и его версия | **нет** | юридический текст готовит владелец; миграция только разрешает значение |
| Ветвь в `consent_records_guard` для этого назначения | **да** | проверка владельца и версии — та же, что у `REQUEST_PROCESSING` |
| Создание канального согласия с этим назначением в P07-01 | **нет** | P07-01 выдаёт только `REQUEST_PROCESSING`; межканальное — P07-02 |
| Привязка с `cross_channel_basis='CUSTOMER_CONSENT'` | **нет** | появляется вместе с веткой MAX в P07-02 |

### 3.3. Изменение `consent_records_guard`

Guard перестаёт быть формовым и становится двухветвевым. Ветвь `FORM` остаётся дословно прежней — это и есть сохранение инварианта P05.

```sql
IF NEW.action = 'GIVEN' THEN
    IF NEW.source = 'FORM' THEN
        -- Прежняя проверка без изменений: живой неистёкший anchor,
        -- текущая версия CONSENT_FORM, документ с purpose REQUEST_PROCESSING.
    ELSIF NEW.source = 'CHANNEL' THEN
        IF NOT EXISTS (SELECT FROM foundation.endpoint_bindings b
            WHERE b.endpoint_id = NEW.channel_endpoint_id AND b.state = 'ACTIVE')
            OR NOT EXISTS (SELECT FROM foundation.channel_endpoints e
                JOIN foundation.channel_connections c ON c.id = e.connection_id
                WHERE e.id = NEW.channel_endpoint_id AND e.state = 'ACTIVE' AND c.state = 'ACTIVE')
            OR NOT EXISTS (SELECT FROM foundation.legal_documents d
                WHERE d.id = NEW.document_id AND d.current_version_id = NEW.document_version_id
                  AND d.purpose = NEW.purpose AND d.kind = 'CONSENT_FORM') THEN
            RAISE EXCEPTION 'Incomplete channel consent' USING ERRCODE='23514';
        END IF;
    END IF;
ELSE  -- REVOKED
    SELECT c.action, c.session_id, c.channel_endpoint_id, c.purpose,
           c.document_id, c.document_version_id
      INTO given_action, given_session, given_endpoint, given_purpose,
           given_document, given_version
      FROM foundation.consent_records c WHERE c.id = NEW.supersedes_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'REVOKED must reference an existing GIVEN event' USING ERRCODE='23503';
    END IF;
    IF given_action <> 'GIVEN' THEN
        RAISE EXCEPTION 'REVOKED must reference a GIVEN event' USING ERRCODE='23514';
    END IF;
    -- Владелец сверяется по своей ветви: для канала session_id пуст,
    -- поэтому прежняя проверка одного session_id пропускала бы чужой отзыв.
    IF given_endpoint IS DISTINCT FROM NEW.channel_endpoint_id
        OR given_session IS DISTINCT FROM NEW.session_id
        OR given_purpose IS DISTINCT FROM NEW.purpose
        OR given_document IS DISTINCT FROM NEW.document_id
        OR given_version IS DISTINCT FROM NEW.document_version_id THEN
        RAISE EXCEPTION 'REVOKED must reference the GIVEN of the same owner, purpose, document and version'
            USING ERRCODE='23514';
    END IF;
    IF NEW.source = 'CHANNEL' AND given_endpoint IS NULL THEN
        RAISE EXCEPTION 'Channel REVOKED must name a channel GIVEN' USING ERRCODE='23514';
    END IF;
    IF NEW.source = 'FORM' AND given_session IS NULL THEN
        RAISE EXCEPTION 'Form REVOKED must name a form GIVEN' USING ERRCODE='23514';
    END IF;
END IF;
```

**Почему прежней проверки было недостаточно.** Действующий guard ([migration.sql:683](../prisma/migrations/20261121000400_settings_legal_references/migration.sql#L683)) сравнивает в ветви `REVOKED` только `session_id`. У канальных записей `session_id IS NULL`, поэтому сравнение `NULL IS DISTINCT FROM NULL` даёт «совпало»: отозвать канальное согласие мог любой аккаунт, указав чужой `GIVEN`. Теперь владельцем считается пара «сессия либо аккаунт», и обе ветви проверяются явно.

**Про назначение в ветви `GIVEN`.** Прежняя редакция жёстко требовала `purpose='REQUEST_PROCESSING'`. Теперь проверяется `d.purpose = NEW.purpose`: правило «документ соответствует назначению согласия» сохраняется, но не запрещает второе назначение. Для `REQUEST_PROCESSING` поведение не меняется; `CROSS_CHANNEL_IDENTITY` получает ту же защиту, а не обходит её.

### 3.4. Правила

1. `GIVEN` требует текущей версии `CONSENT_FORM` для `purpose='REQUEST_PROCESSING'` — в обеих ветвях. Устаревший текст отвергается, а не принимается молча.
2. `GIVEN` из канала требует действующей привязки аккаунта и активного подключения: доказательство номера и согласие относятся к одному аккаунту.
3. `REVOKED` обязан назвать точный `GIVEN` того же владельца, документа и версии; один `GIVEN` имеет не более одного `REVOKED`.
4. Строки не обновляются и не удаляются; исправление — новая запись.
5. Действующее согласие = `GIVEN`, не отозванное, с текущей версией документа на момент проверки.
6. **Согласие нельзя перенести.** Ветви не пересекаются: согласие с `source='CHANNEL'` не может быть привязано к веб-заявке, и наоборот — это гарантировано ограничением `consent_records_owner_exactly_one_check` и раздельными уникальными индексами.

### 3.5. Последствия для P05

| Что | Изменение |
|---|---|
| Существующие строки | `session_id NOT NULL` → nullable, но все исторические строки имеют `source='FORM'` и заполненную сессию: новые ограничения они проходят без правок |
| `request_session_submits` | FK на `(id, session_id, ...)` остаётся; ветвь `CHANNEL` его не использует |
| `file_upload_intents` | Опирается на `(consent_record_id, owner_request_session_id, ...)`: для канальных согласий вложения недоступны, и это правильно — вложения относятся к P07-04 |
| Проверки P05 | Регрессии `p05-intake-http` и `p05-fence-profiles` обязаны пройти без изменения ожиданий |

---

## 4. Актор `C`

### 4.1. Изменения `request_events`

```sql
ALTER TABLE foundation.request_events ADD COLUMN actor_channel_endpoint_id uuid;
ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_channel_endpoint_fkey
    FOREIGN KEY (actor_channel_endpoint_id)
    REFERENCES foundation.channel_endpoints(id) ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE foundation.request_events DROP CONSTRAINT request_events_actor_type_check;
ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_type_check
    CHECK (actor_type COLLATE "C" IN ('F','STAFF','SYSTEM','C'));
```

### 4.2. Формула `principal`

```sql
NEW.principal IS DISTINCT FROM (CASE NEW.actor_type
    WHEN 'F'     THEN 'F:'     || NEW.actor_session_id::text
    WHEN 'C'     THEN 'C:'     || NEW.actor_channel_endpoint_id::text
    WHEN 'STAFF' THEN 'STAFF:' || NEW.actor_staff_id::text
END)
```

Формула остаётся тотальной: `SYSTEM` в `request_events` не используется ни одним путём P05, и новая ветвь его не добавляет.

### 4.3. Проверка ровно одного актора

```sql
ALTER TABLE foundation.request_events ADD CONSTRAINT request_events_actor_exactly_one_check CHECK (
    (actor_type = 'F'     AND actor_session_id IS NOT NULL AND actor_staff_id IS NULL AND actor_channel_endpoint_id IS NULL)
 OR (actor_type = 'STAFF' AND actor_staff_id IS NOT NULL AND actor_session_id IS NULL AND actor_channel_endpoint_id IS NULL)
 OR (actor_type = 'C'     AND actor_channel_endpoint_id IS NOT NULL AND actor_session_id IS NULL AND actor_staff_id IS NULL)
 OR (actor_type = 'SYSTEM' AND actor_session_id IS NULL AND actor_staff_id IS NULL AND actor_channel_endpoint_id IS NULL));
```

### 4.4. Перечень команд для `C`

Первая версия: только `CreateRepair`. Остальные клиентские команды (`CancelRequest`, `WithdrawPhonePermission`) подключаются в P07-04/05 отдельной версией workflow.

Перечень допустимых пар «актор — команда» в блоке `Incomplete request effect` ([migration.sql:375-379](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L375)) расширяется **отдельной дизъюнкцией**, а не правкой существующих:

```sql
OR (NEW.actor_type='C' AND NEW.actor_channel_endpoint_id IS NOT NULL
    AND NEW.actor_session_id IS NULL AND NEW.actor_staff_id IS NULL
    AND NEW.command IN ('CreateRepair'))
```

Без этого `CreateRepair` от `C` отвергается этим блоком раньше, чем проверяется форма заявки: блок классифицирует актора и команду до проверки доказательств создания.

### 4.5. Классификатор акторов в workflow

`ActorClass` уже содержит `'C'`: `export type ActorClass = 'F' | 'S' | 'T' | 'C' | 'System' | 'F+CLAIMANT'` ([registry.ts:54](../apps/api/src/requests/workflow/registry.ts#L54)). Менять тип не нужно.

При этом `decide()` получает `actor:'C'`, а строки P05 объявляют `actors:['F','S']` и на `C` не совпадают — это и есть требуемое «действующие инварианты F/S сохраняются». Отдельно проверить: `Actor` в `effects.ts` (`'F' | 'STAFF'`) и `ActorClass` в workflow — **разные** перечисления с разными значениями; расширяется только `Actor` в `effects.ts` (§7.1), потому что `principal` строится из него.

### 4.6. Платформа создавшей заявки (решение D3, уточнено владельцем)

Одного `actor_type='C'` недостаточно: при разборе нужно видеть, из какого именно мессенджера пришла заявка. Поэтому платформа фиксируется дважды и оба раза неизменно:

1. **В событии** — через `actor_channel_endpoint_id` → `channel_endpoints.connection_id` → `channel_connections.provider`. Отдельной колонки не нужно: цепочка уже есть и защищена FK.
2. **В происхождении** — `request_channel_origins.provider` (см. §1.2), денормализованно, чтобы фильтр реестра и карточка не делали лишний join.

Согласованность обязательна и проверяется в guard:

```sql
IF NEW.actor_type='C' THEN
    IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
        JOIN foundation.channel_endpoints e ON e.id = o.endpoint_id
        JOIN foundation.channel_connections c ON c.id = e.connection_id
        WHERE o.request_id = NEW.request_id AND o.endpoint_id = NEW.actor_channel_endpoint_id
          AND o.provider = c.provider) THEN
        RAISE EXCEPTION 'Channel origin platform mismatch' USING ERRCODE='23514';
    END IF;
END IF;
```

Правило: `request_channel_origins.provider` никогда не выводится из запроса клиента — только из `channel_connections.provider`, прочитанного по аутентифицированному подключению. Адаптер не может подменить платформу.

---

## 5. Создание заявки актором `C` (решение D1)

### 5.1. Новая строка workflow

```ts
{
  command: 'CreateRepair', actors: ['C'], from: null, requiresType: 'REPAIR',
  to: ['NEW'], targetSelector: null, resultingType: 'REPAIR',
  decision: 'EXECUTABLE', awaitDependency: null, branch: 'MESSENGER',
}
```

Поле `versions` **не вводится** (решение D5): проект до релиза, сохранённых заявок нет. Безопасность обеспечивается тем, что строка не совпадает с прежними по актору: `actors:['C']` против `['F']`/`['S']`, поэтому `decide()` для F/S её не выберет. Защита от будущих правок — тест `p07-workflow-compat.test.ts` (§15), а не механизм версий.

### 5.2. Третья форма в `request_effect_guard`

Ветвь `CreateRepair` становится дизъюнкцией из трёх форм. Первые две — действующие, без изменений:

```sql
IF NEW.actor_type='STAFF' AND state.status='NEW' AND preference_mode='PHONE' THEN
    -- форма 1, без изменений
ELSIF state.status IN ('WAITING_TELEGRAM_LINK','WAITING_CHANNEL_LINK') AND preference_mode='MESSENGER' THEN
    -- форма 2, без изменений
ELSIF NEW.actor_type='C' AND state.status='NEW' AND preference_mode='MESSENGER' THEN
    IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
            WHERE o.request_id=NEW.request_id AND o.endpoint_id=NEW.actor_channel_endpoint_id)
        OR EXISTS (SELECT FROM foundation.phone_permission_events p WHERE p.event_id=NEW.id)
        OR EXISTS (SELECT FROM foundation.request_channel_choices c WHERE c.request_id=NEW.request_id)
        OR (SELECT count(*) FROM foundation.request_call_policies p
            WHERE p.request_id=NEW.request_id) <> 1 THEN
        RAISE EXCEPTION 'Incomplete channel intake for a customer repair' USING ERRCODE='23514';
    END IF;
ELSE
    RAISE EXCEPTION 'Repair intake matches no reviewed form' USING ERRCODE='23514';
END IF;
```

Форма требует: происхождение канала от того же endpoint, который указан актором; ноль телефонных строк; ноль записей `request_channel_choices`; ровно одну запись политики звонка.

### 5.2.1. Связь доказательства с заявкой

Проверка «происхождение существует» слишком слабая: она не доказывает, что доказательство погашено **именно этой** заявкой и относится к её endpoint, подключению и привязке. Без этой проверки строка происхождения могла бы ссылаться на чужой proof, а `channel_proofs.consumed_by_request_id` оставался бы непроверенным.

Полная проверка согласованности в той же ветви:

```sql
IF NOT EXISTS (
    SELECT FROM foundation.request_channel_origins o
    JOIN foundation.channel_proofs     proof    ON proof.id = o.proof_id
    JOIN foundation.channel_endpoints  ep       ON ep.id = o.endpoint_id
    JOIN foundation.endpoint_bindings  binding  ON binding.id = o.binding_id
    JOIN foundation.consent_records    consent  ON consent.id = o.consent_id
    JOIN foundation.channel_connections conn    ON conn.id = o.connection_id
    JOIN foundation.legal_documents     doc      ON doc.id = consent.document_id
    WHERE o.request_id = NEW.request_id
      -- актор и происхождение указывают на один и тот же аккаунт
      AND o.endpoint_id = NEW.actor_channel_endpoint_id
      -- доказательство погашено этой заявкой, а не другой
      AND proof.consumed_by_request_id = NEW.request_id
      AND proof.state = 'CONSUMED'
      -- доказательство относится к тому же аккаунту и подключению
      AND proof.endpoint_id = o.endpoint_id
      AND proof.connection_id = o.connection_id
      AND ep.connection_id = conn.id
      -- провайдер происхождения совпадает с провайдером подключения
      AND o.provider = conn.provider
      -- ДОКАЗАННЫЙ НОМЕР принадлежит исходной идентичности заявки
      AND EXISTS (SELECT FROM foundation.phone_identity_numbers n
                  WHERE n.identity_id = o.identity_id
                    AND n.number_digest = proof.number_digest
                    AND n.valid_to IS NULL)
      -- привязка действует и ведёт к той же идентичности
      AND binding.endpoint_id = o.endpoint_id
      AND binding.identity_id = o.identity_id
      AND binding.state = 'ACTIVE'
      -- согласие принадлежит тому же аккаунту, дано, актуально и не отозвано
      AND consent.channel_endpoint_id = o.endpoint_id
      AND consent.source = 'CHANNEL' AND consent.action = 'GIVEN'
      AND consent.purpose = 'REQUEST_PROCESSING'
      -- редакция текста должна быть текущей на момент создания заявки
      AND doc.purpose = 'REQUEST_PROCESSING' AND doc.kind = 'CONSENT_FORM'
      AND doc.current_version_id = consent.document_version_id
      AND NOT EXISTS (SELECT FROM foundation.consent_records rev WHERE rev.supersedes_id = consent.id)
) THEN
    RAISE EXCEPTION 'Channel origin is not bound to this request' USING ERRCODE='23514';
END IF;
```

Правило: `request_channel_origins` — это **замкнутая цепочка**, а не четыре независимых ссылки. Каждое звено проверяется на совпадение с остальными:

| Звено | Что обязано совпасть |
|---|---|
| Актор | `request_events.actor_channel_endpoint_id` = `origin.endpoint_id` |
| Доказательство | `consumed_by_request_id` = эта заявка; `state='CONSUMED'`; тот же `endpoint_id` и `connection_id` |
| **Номер** | `proof.number_digest` = digest **открытого** периода владения исходной идентичности `origin.identity_id` |
| Провайдер | `origin.provider` = `channel_connections.provider` подключения |
| Привязка | `endpoint_id` = аккаунт; `state='ACTIVE'`; `identity_id` = исходная принадлежность заявки |
| Согласие | `channel_endpoint_id` = аккаунт; `source='CHANNEL'`; `purpose='REQUEST_PROCESSING'`; `GIVEN`; не отозвано |
| Редакция текста | `legal_documents.current_version_id` = `consent.document_version_id` |

Погашение — обязательное условие: если `consumed_by_request_id` не проставлен, заявка отвергается. Это делает невозможным «переиспользовать» доказательство, оставив его формально `FRESH`.

**Почему проверка `state='ACTIVE'` обязательна.** Без неё заявку можно было бы создать по привязке, которую уже отозвали: строка `endpoint_bindings` остаётся в базе после отзыва (меняется только `state`), поэтому ссылка по `id` продолжает находиться. Отозванная привязка должна давать отказ, а не проходить проверку «строка существует».

**Почему нужна текущая редакция согласия.** Версия документа в строке согласия — это снимок на момент согласия. Если текст с тех пор обновился, заявка создаётся на основании редакции, которую клиент не видел. Проверка `current_version_id` закрывает это на уровне БД, а не только в приложении.

**Почему нужна сверка номера (D63).** Прежняя проверка связывала доказательство с аккаунтом, подключением и привязкой, но **не с номером**. Все остальные звенья при этом могли совпадать: тот же endpoint, то же подключение, действующая привязка к идентичности — а `proof.number_digest` относился к другому номеру. Тогда заявка на номер A ссылалась бы на доказательство номера B, и происхождение переставало быть доказательством.

Проверка требует, чтобы доказанный номер был **открытым периодом владения** именно исходной идентичности заявки:

```sql
AND EXISTS (SELECT FROM foundation.phone_identity_numbers n
            WHERE n.identity_id = o.identity_id
              AND n.number_digest = proof.number_digest
              AND n.valid_to IS NULL)
```

`valid_to IS NULL` — не украшение: закрытый период означает, что номер больше не принадлежит этой идентичности, и доказательство, выпущенное на него, не подтверждает текущую принадлежность.

**Тест, который это доказывает:** аккаунт и подключение совпадают, привязка активна, согласие действует — но `proof.number_digest` относится к другому номеру. Ожидается отказ `23514`, и ни одной новой строки в базе. Без этой проверки тест проходит успешно, то есть дефект невидим.

**Дельта 032 для изолированной истории.** Guard из миграции 028 с уточнением 031 проверяет открытый период. Миграция 032 добавляет второе основание только для изолированной истории без собственного открытого периода. Оно требует допустимого неизменяемого решения `ISOLATED` по правилам P07-02, ссылающегося на конкретную действующую привязку, её endpoint и новую исходную идентичность. Digest решения совпадает со свежим доказательством, погашенным этой заявкой. Остальные проверки §5.2.1 действуют в обеих ветвях. Если у идентичности уже есть открытый период, применяется проверка по нему. Отзыв или замена привязки исключает прежнее решение. Эта ветвь не открывает старую историю и не создаёт второе владение номером. [Детали P07-02](P07-02-CONTRACT.md#36-блокировки-транзакция-изолированная-идентичность).

### 5.3. Доказательство создания для `C`

Существующий блок проверки формы ([migration.sql:399-411](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L399)) построен как `IF NEW.actor_type='F' THEN … ELSE …`, где `ELSE` означает `STAFF`. Добавление отдельного блока ниже **не сработает**: `C` попадёт в `ELSE` и потребует `MANUAL_INTAKE` сотрудника. Поэтому ветвь перестраивается на явные `ELSIF`:

```sql
IF NEW.actor_type='F' THEN
    IF NOT EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.event_id=NEW.id
        AND s.request_id=NEW.request_id AND s.session_id=NEW.actor_session_id)
        OR EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id AND e.purpose='MANUAL_INTAKE') THEN
        RAISE EXCEPTION 'Incomplete form submit' USING ERRCODE='23514';
    END IF;
ELSIF NEW.actor_type='C' THEN
    IF NOT EXISTS (SELECT FROM foundation.request_channel_origins o
            JOIN foundation.consent_records c ON c.id=o.consent_id
        WHERE o.request_id=NEW.request_id AND o.endpoint_id=NEW.actor_channel_endpoint_id
          AND c.source='CHANNEL' AND c.channel_endpoint_id=NEW.actor_channel_endpoint_id
          AND c.action='GIVEN' AND NOT EXISTS (
              SELECT FROM foundation.consent_records r WHERE r.supersedes_id=c.id))
        OR EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.request_id=NEW.request_id)
        OR EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id AND e.purpose='MANUAL_INTAKE') THEN
        RAISE EXCEPTION 'Incomplete channel submit' USING ERRCODE='23514';
    END IF;
ELSE
    IF NOT EXISTS (SELECT FROM foundation.request_staff_evidence e WHERE e.request_id=NEW.request_id
        AND e.purpose='MANUAL_INTAKE' AND e.staff_id=NEW.actor_staff_id)
        OR EXISTS (SELECT FROM foundation.request_session_submits s WHERE s.request_id=NEW.request_id) THEN
        RAISE EXCEPTION 'Incomplete manual submit' USING ERRCODE='23514';
    END IF;
END IF;
```

Ветвь `C` дополнительно запрещает одновременное присутствие формы и ручного доказательства: происхождение заявки должно быть единственным, иначе она получит два основания видимости.

### 5.4. Совместимость стартового состояния

`NEW` не входит в `is_waiting_link` (генерируемая колонка зависит от статуса), поэтому заявка `C` не считается ожидающей привязки. `StartReview` уже допускает `from:['NEW','CALLBACK_REQUIRED']` и `branch:null`, то есть подходит и для `MESSENGER`.

---

## 6. Запрет звонка (решение D2)

### 6.1. Таблица

```sql
CREATE TABLE foundation.request_call_policies (
    request_id uuid PRIMARY KEY,
    mode       varchar(16) NOT NULL,
    source     varchar(16) NOT NULL,
    event_id   uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT request_call_policies_request_fkey FOREIGN KEY (request_id)
        REFERENCES foundation.requests(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_call_policies_event_fkey FOREIGN KEY (event_id)
        REFERENCES foundation.request_events(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT request_call_policies_mode_check CHECK (mode IN ('DO_NOT_CALL','UNSPECIFIED')),
    CONSTRAINT request_call_policies_source_check CHECK (source IN ('CUSTOMER_CHANNEL','STAFF_MANUAL','LEGACY'))
);
```

### 6.2. Семантика

| Состояние | Значение |
|---|---|
| `DO_NOT_CALL` | Клиент явно запретил звонок по этой заявке. Запрет сохраняется и виден сотруднику |
| `UNSPECIFIED` | Клиент не ставил галочку. Это **не** согласие на звонок |
| Строка отсутствует | Заявка P05 (F или S), действуют прежние правила `GIVEN` |

### 6.3. Предикат права на звонок

```sql
-- callAllowed(request)
coalesce((SELECT p.mode FROM foundation.request_call_policies p
          WHERE p.request_id=request.id), 'UNSPECIFIED') = 'UNSPECIFIED'
AND <livePhonePermission>
```

Отсутствие запрета не создаёт права: второй конъюнкт требует действующего `GIVEN`. Это дословно выполняет правило «Снятая галочка сама по себе не даёт согласия на звонок».

### 6.4. Эффект на P06

`callbackRequired` и `livePhonePermission` получают дополнительный конъюнкт `callAllowed`. Для заявок P05 поведение не меняется: строки политики нет, `coalesce` даёт `UNSPECIFIED`.

---

## 7. Идемпотентность

### 7.1. Ключ и пространство имён

Ключ отправки действует в контексте проверенного аккаунта: `principal = 'C:<endpoint_id>'`. Это уже обеспечено механикой P05: HMAC namespace и advisory-lock берут `principal` ([effects.ts:18](../apps/api/src/requests/intake/effects.ts#L18), [:26-29](../apps/api/src/requests/intake/effects.ts#L26), [:100](../apps/api/src/requests/intake/effects.ts#L100)). Отдельного поля не требуется — нужно лишь расширить `Actor` значением `'C'`.

```ts
export interface Actor { readonly kind: 'F' | 'STAFF' | 'C'; readonly id: string }
```

### 7.2. Канонический интент для актора `C`

`intentOf` хэширует проводное тело ([effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22)). Для `C` проводной DTO содержит `issuedAt` и `payloadSha256` доказательства, которые меняются при каждом новом подтверждении номера. Если хэшировать их, законный повтор после истечения срока доказательства вернул бы ложный `IDEMPOTENCY_KEY_REUSED`.

Поэтому для актора `C` канонический интент строится из **стабильного доменного объекта**, а не из тела запроса. Единственный источник истины по составу — [P07-01 §4.5](P07-01-CONTRACT.md#45-таблица-полей-отпечатка); здесь он повторяется дословно, чтобы расхождение было видно при чтении:

```ts
interface ChannelIntentBody {
  readonly appliance: P07ApplianceInput;   // тип, бренд, модель
  readonly fault: P07FaultInput;           // неисправность; description живёт ВНУТРИ fault
  readonly address: P07AddressInput;
  readonly preferredWindows: readonly { readonly from: string; readonly to: string }[];
  readonly noCall: boolean;
  readonly consent: { readonly documentVersionId: string };   // evidenceRef НЕ входит
}
```

`provider`, `connectionId`, `subject`, `endpointId` в интент не входят: они принадлежат проверенному контексту и пространству ключа. `issuedAt`, `payloadSha256`, `senderLink` не входят: они принадлежат доказательству. `consent.evidenceRef` не входит по той же причине — это идентификатор конкретного акта, он меняется при повторном подтверждении согласия.

**Проверка повтора после нового подтверждения согласия.** Обязательный тест: создать заявку, отозвать согласие, подтвердить согласие заново (новый `evidenceRef`, тот же `documentVersionId`), повторить отправку с тем же ключом и тем же содержимым. Ожидается `replayed:true` и исходный результат, а не `IDEMPOTENCY_KEY_REUSED`. Если `evidenceRef` попадёт в отпечаток, этот тест упадёт — он и есть защита от возврата дефекта.

Изменение содержимого по-прежнему даёт `IDEMPOTENCY_KEY_REUSED`; повтор с новым доказательством того же содержимого — исходный receipt.

### 7.3. Исходы

| Ситуация | Результат | HTTP |
|---|---|---|
| Новый ключ, запись успешна | `applied:true`, `201` | 201 |
| Тот же ключ, то же содержимое, заявка существует | Исходный receipt, `replayed:true` | 200 |
| Тот же ключ, другое содержимое | `IDEMPOTENCY_KEY_REUSED` | 409 |
| Тот же ключ, но привязка аккаунта отозвана | `NOT_FOUND` — исход не раскрывается | 404 |
| Конкурентный повтор того же ключа | advisory-lock сериализует; второй получает replay | 200 |
| Конкурентное создание первым обращением для того же номера | сериализуется на `phone_identity_numbers_open_number_key`; проигравший получает `IDENTITY_CONFLICT` | 409 |
| Тот же ключ, другая заявка (другой endpoint) | независимые ключи, конфликта нет | — |

### 7.4. Проверка действующей связи при повторе

Повтор **сначала** проверяет действующую привязку (`endpoint_bindings.state='ACTIVE'` для этого endpoint и исходной идентичности заявки). При отозванной привязке исход не возвращается: `404 NOT_FOUND`. Это требование спеки [§20](P07-01-SPEC.md#L20) «возвращает исходный результат после проверки действующей связи».

---

## 8. Словарь клиентских статусов (решение D6)

### 8.1. Отображение

```ts
export const CLIENT_STATUS_MAP = Object.freeze({
  NEW: 'ACCEPTED',
  CALLBACK_REQUIRED: 'ACCEPTED',
  WAITING_TELEGRAM_LINK: 'ACCEPTED',
  WAITING_CHANNEL_LINK: 'ACCEPTED',
  MANAGER_REVIEW: 'UNDER_REVIEW',
  WAITING_ASSIGNMENT: 'IN_PROGRESS',
  ASSIGNED: 'IN_PROGRESS',
  TECHNICIAN_ACCEPTED: 'IN_PROGRESS',
  ON_THE_WAY: 'IN_PROGRESS',
  ARRIVED: 'IN_PROGRESS',
  DIAGNOSTICS: 'IN_PROGRESS',
  WAITING_ESTIMATE_APPROVAL: 'IN_PROGRESS',
  IN_PROGRESS: 'IN_PROGRESS',
  WAITING_PARTS: 'IN_PROGRESS',
  PAUSED: 'IN_PROGRESS',
  TECHNICIAN_COMPLETED: 'IN_PROGRESS',
  REVISIT_REQUIRED: 'IN_PROGRESS',
  CLOSED: 'CLOSED',
  CANCELLED: 'CANCELLED',
} as const);

export type ClientStatus = 'ACCEPTED' | 'UNDER_REVIEW' | 'IN_PROGRESS' | 'CLOSED' | 'CANCELLED' | 'UNKNOWN';
```

### 8.2. Правила

1. Неизвестное внутреннее значение → `UNKNOWN`. Внутреннее имя статуса клиенту не передаётся никогда.
2. Добавление статуса в `ALL_STATUSES` без записи в `CLIENT_STATUS_MAP` — ошибка сборки: тест-оракул сверяет множества.
3. Отображение не содержит служебных полей: ни причины, ни исполнителя, ни города, ни комментариев.

---

## 9. Видимость заявки в P06

### 9.1. Третий дизъюнкт

`registryVisibilitySql` ([registry/store.ts:39-58](../apps/api/src/requests/registry/store.ts#L39)) получает третью ветвь:

```sql
OR EXISTS (
  SELECT FROM foundation.request_channel_origins origin
  JOIN foundation.consent_records consent ON consent.id = origin.consent_id
  JOIN foundation.legal_documents document ON document.id = consent.document_id
  JOIN foundation.request_events e ON e.request_id = origin.request_id AND e.actor_type='C'
    AND e.actor_channel_endpoint_id = origin.endpoint_id AND e.command='CreateRepair' AND e.resulting_version=1
  JOIN foundation.request_command_receipts r ON r.event_id = e.id AND r.request_id = e.request_id
    AND r.version = e.resulting_version AND r.correlation_id = e.correlation_id AND r.command = e.command
    AND r.resulting_status = e.details->>'status' AND octet_length(r.fingerprint) = 32
  WHERE origin.request_id = request.id
    AND consent.source='CHANNEL' AND consent.channel_endpoint_id = origin.endpoint_id
    AND consent.purpose='REQUEST_PROCESSING' AND consent.action='GIVEN'
    AND document.purpose='REQUEST_PROCESSING' AND document.kind='CONSENT_FORM'
    ${requireCurrentDocument ? 'AND document.current_version_id = consent.document_version_id' : ''}
    AND NOT EXISTS (SELECT FROM foundation.consent_records revoked WHERE revoked.supersedes_id = consent.id)
    AND ${REQUEST_RECEIPT_COMPLETE_SQL}
)
```

### 9.2. Требование к карточке

Карточка сейчас не использует `registryVisibilitySql` и опирается на `formBasis`/`manualBasis` ([service.ts:440-449](../apps/api/src/requests/intake/service.ts#L440)). Контракт требует ввести общий `requestBasis(row)` с тремя ветвями и перевести карточку, команды и поиск на него. Это изменение поведения карточки, а не только добавление ветви.

### 9.3. Поиск по телефону

Телефонный поиск требует `contact_mode='PHONE'` и действующего `GIVEN` ([store.ts:89-96](../apps/api/src/requests/registry/store.ts#L89)). У заявки `C` этого нет и быть не может. Поэтому:

- телефонный токен для заявок `C` не индексируется (`phoneEnabled=false`);
- поиск по номеру заявку `C` не находит — это осознанное поведение первого среза, а не дефект;
- поиск по имени и публичному номеру работает.

Полнота поиска по историческим номерам — предмет P07-02, не 01.

### 9.4. Фильтр провайдера и лента событий

Две точки P06 скрывают заявку `C`, если их не изменить:

1. **Фильтр провайдера в реестре** опирается только на `request_channel_choices` ([registry/store.ts:190](../apps/api/src/requests/registry/store.ts#L190)), которых у `C` нет по форме §5.2. Заменяется на `coalesce(channel.provider, origin.provider)`.
2. **Лента событий карточки** допускает только `F`/`STAFF` и вернёт `NOT_READY` на заявке `C` ([card/store.ts:63](../apps/api/src/requests/card/store.ts#L63)). Допускается `'C'`.

### 9.5. Паритет с ветвью F

В ветви формы присутствует условие `r.version <= request.row_version` ([registry/store.ts:47](../apps/api/src/requests/registry/store.ts#L47)); в третьей ветви оно избыточно, потому что происхождение создаётся только событием версии 1. Условие всё равно включается для паритета: расхождение предикатов между ветвями — источник будущих ошибок при добавлении версий.

### 9.6. Метка источника (решение D7, уточнено владельцем)

Владелец выбрал **отдельную метку на каждый мессенджер**, а не общую «Бот». Поэтому в справочник `REQUEST_SOURCE` (COMPANY scope) добавляются три записи:

| Код | Отображаемое название | Когда пишется |
|---|---|---|
| `CHANNEL_TG` | Telegram | `provider='TG'` |
| `CHANNEL_VK` | VK | `provider='VK'` |
| `CHANNEL_MAX` | MAX | `provider='MAX'` |

Правила:

1. Метка выбирается сервером по `request_channel_origins.provider`, а не приходит от клиента или адаптера.
2. `request_intake_provenance.source_entry_id`/`source_version_id` указывают на конкретную версию записи справочника — как для F/S. Это сохраняет обязательность provenance ([migration.sql:392](../prisma/migrations/20261125000100_request_intake_effects/migration.sql#L392)).
3. Приложение использует закрытое соответствие провайдеров и кодов из таблицы выше. При приёме оно разрешает код в COMPANY-справочнике и передаёт найденный ID в действующую проверку `activeReference` в той же транзакции. ID не задаётся отдельным конфигом развёртывания.
4. В карточке источник показывается названием записи; в реестре — фильтром `sourceId` ([filters.ts:31](../apps/api/src/requests/registry/filters.ts#L31)).

#### Миграция 029: системные записи без проверяющего (D70)

**Проблема.** `reference_entry_versions.reviewed_by` объявлен `NOT NULL` с внешним ключом на `foundation.staff` ([migration.sql:125](../prisma/migrations/20261121000400_settings_legal_references/migration.sql#L125)). На момент миграции сотрудников нет, поэтому вставить три метки миграцией было нельзя. Оставить это «провижинингом» значило бы требовать ручного шага при каждом развёртывании, а без метки первая же заявка из бота падает на шаге 13 с `CONFLICT`.

**Решение владельца:** записи, которые заводит система, не требуют проверяющего. Проверяющий нужен там, где справочник правит человек.

Миграция 029 снимает `NOT NULL` с `reference_entry_versions.reviewed_by` и добавляет `CHECK (reviewed_by IS NOT NULL OR source_ref LIKE 'system:%')`. Проверка вставки допускает `reviewed_by IS NULL` только под ролью `fixlevelup_migrator`. Префикс `system:` зарезервирован для этой роли. Штатные команды по-прежнему проставляют проверившего сотрудника и отвергают зарезервированный префикс. Тест выполняет обе проверки также прямой вставкой под `fixlevelup_runtime`.

Метки создаются последовательными операторами в одной транзакции миграции. Существующий [внешний ключ текущей версии](../prisma/migrations/20261121000400_settings_legal_references/migration.sql#L168) и [триггер вставки версии](../prisma/migrations/20261121000400_settings_legal_references/migration.sql#L417) сохраняются.

1. Найти запись каждого кода по `(type='REQUEST_SOURCE', scope='COMPANY', code)`. Если записи нет, вставить её с `current_version_id=NULL`. Использовать фактический ID найденной или новой записи. Опубликованная действующая версия сохраняется. Архивная запись, недействующий опубликованный указатель или несовместимая история без указателя прерывают миграцию с указанием кода.
2. Для записи без указателя и без прежних версий вставить первую версию по её фактическому ID. Указать `reviewed_by=NULL`, `source_ref='system:p07-channel-source'`, `valid_from` и `published_at` взять из серверных часов миграции, `valid_until=NULL`. UUID новых записей и версий фиксируются при реализации.
3. Установить `current_version_id` на вставленную версию, пока запись заблокирована. `reference_entries_guard` увеличивает `row_version` сам. После повторного запуска блока наполнения опубликованные метки и их версии остаются прежними. Повтор применения DDL контролируется журналом миграций.

В 01a обновить `ReferenceEntryVersion.reviewedBy` и связь `reviewer` до nullable в Prisma и физическую проверку P03 в профиле P07. Она ожидает nullable-колонку, новый CHECK и запрет системной вставки для runtime. Исторический профиль P03/S0–S3 сохраняет прежний `NOT NULL`. На схеме P07 штатные справочники P03, потребители P05/P06 и разрешение всех трёх меток проходят регрессии. [Prisma](../prisma/schema.prisma#L664) · [Физическая проверка P03](../apps/api/src/infrastructure/database/legacy-readiness.ts#L46).

Если код отсутствует или текущая версия недоступна на шаге 13, наружу возвращается `CONFLICT`, внутренняя причина `SOURCE_NOT_PROVISIONED` фиксируется без персональных данных.

### 9.7. Счётчик дашборда

`newRequests` строится по статусу `NEW` ([dashboard/contract.ts:17](../apps/api/src/requests/dashboard/contract.ts#L17)) и после добавления третьей ветви видимости включает заявки `C` автоматически — отдельной правки не требуется. `callbackRequired` требует конъюнкта `callAllowed` (§6.3): заявка с `DO_NOT_CALL` не должна считаться требующей звонка ([dashboard/store.ts:36](../apps/api/src/requests/dashboard/store.ts#L36)).

---

## 10. Активность

1. Активность ведётся **по идентичности**, не по endpoint и не по заявке.
2. Учитываются только действия самого клиента: успешное чтение истории, создание заявки, явный запуск бота по аутентифицированному событию.
3. Не учитываются: доставка уведомления, повтор webhook, фоновая проверка, действия сотрудника.
4. Отметка монотонна: `GREATEST(last_qualified_at, dbClock())` в одной транзакции с действием.
5. Порог неактивности — серверная отметка + настроенное целое число календарных месяцев от 1 до 60 (по умолчанию 6), расчёт в UTC с ограничением дня последним днём целевого месяца.
6. Первый запуск новым аккаунтом не продлевает срок прежней идентичности: сравнение выполняется **до** учёта нового входа.

---

## 11. Коды отказа

Дополнение к `RequestFailureCode` ([errors.ts:3-7](../apps/api/src/requests/intake/errors.ts#L3)):

| Код | HTTP | Когда |
|---|---|---|
| `CHANNEL_PROOF_REQUIRED` | 403 | Нет доказательства номера, метод недопустим, endpoint чужой, доказательство уже израсходовано |
| `CHANNEL_PROOF_STALE` | 409 | Доказательство просрочено |
| `CHANNEL_ORIGIN_REQUIRED` | 403 | Нет происхождения канала для команды `C` |
| `IDENTITY_CONFLICT` | 409 | Номер перевыдан другой идентичности или совпадение неоднозначно |
| `BINDING_REVOKED` | 404 | Привязка отозвана; исход не раскрывается |
| `HISTORY_NOT_AVAILABLE` | 404 | История недоступна по правилам Б3/Б4 |

Расход доказательства не вводит отдельного кода: израсходованное доказательство — это отсутствие доказательства, поэтому ответ `CHANNEL_PROOF_REQUIRED`. Отдельный код стал бы оракулом «этим номером уже создавали заявку».

### 11.1. Правило раскрытия

Отсутствие доступа к чужой истории всегда `404`, никогда `403`. `403` означает «аутентифицирован, но действие запрещено для собственного ресурса».

**Про `IDENTITY_CONFLICT` (D43).** В изолированном P07-01 сверка известного номера работает по упрощённому допуску D43. С P07-02 доверенное однозначное доказательство нового непривязанного endpoint при неоднозначной принадлежности или известной перевыдаче допускает отдельную историю без второго периода. Несовместимая привязка или противоречивое доказательство дают отказ по контракту 02. Запрос недоступной чужой истории остаётся нейтральным 404. [Правила P07-02](P07-02-CONTRACT.md#35-неоднозначность-и-конфликт).

---

## 12. Порядок миграций

Миграции добавочные, в этом порядке; каждая оставляет БД работоспособной для P05/P06.

| № | Содержание | Совместимость |
|---|---|---|
| 025 | `channel_connections`, `channel_endpoints`, `channel_proofs`, `phone_identities`, `phone_identity_numbers`, `endpoint_bindings`, `identity_activity` + гранты | Только новые таблицы; P05 не затронут |
| 026 | `consent_records`: `session_id` nullable, `channel_endpoint_id`, `source` + `CHANNEL`, `owner_exactly_one`, раздельный канальный уникальный индекс, двухветвевой guard с проверкой владельца в `REVOKED`, назначение `CROSS_CHANNEL_IDENTITY` в трёх перечислениях. После них добавляются FK и guard межканального согласия для `endpoint_bindings` | Исторические строки `FORM` проходят прежнюю ветвь без изменений. Индекс веб-согласий сохраняется |
| 027 | `request_channel_origins`, `request_call_policies` | Только новые таблицы |
| 028 | `request_events`: колонка `actor_channel_endpoint_id`, `actor_type` + `C`, `exactly_one`, новая формула `principal` в `request_effect_guard`, третья форма `CreateRepair` | Исторические строки F/STAFF проходят прежние ветви без изменений |
| 029 | `REQUEST_SOURCE` entries `CHANNEL_TG`, `CHANNEL_VK`, `CHANNEL_MAX`: системные записи справочника без проверяющего (§9.6, D70). Идемпотентно | Новые версии справочника; существующие записи не меняются |
| 030 | Индексы и ACL для новых таблиц | — |
| 031 | [Уточнение `request_effect_guard`](../prisma/migrations/20261201000700_p07_request_effect_actor_guard/migration.sql). Ветки ожидания привязки доступны F/STAFF, актор C проходит отдельную проверку `REPAIR / MESSENGER / NEW` | Миграция 028 сохранена. Профиль P07 включает исправление |
| 032 | Календарная арифметика, `identity_continuations`, `number_reissue_events`, журнал повтора команд и дополнительное основание в guard для изолированной истории (P07-02a) | Прежний путь по открытому периоду и ветви F/S сохраняются |
| 033 | `channel_link_confirmations`, предъявления двух доказательств, изменения номера и согласия, журнал использования доказательств и FK для связи решения D25 с погашенным подтверждением (P07-02b) | Режимы доступа и исходная принадлежность заявок сохраняются |
| 034 | Challenge, completion, временный снимок кандидата и журнал (P07-03) | Новые таблицы, добавочная ветвь guard |
| 035 | Очередь, коды А1.2, связь конвертации, приглашения А3, отметки контакта и каталожная запись `requests.preliminary.read` (P07-03, D71) | Новые таблицы, добавочная ветвь владения в request_files, расширение guard и правка перечней `request_role_grant_guard` |
| 036 | Новые таблицы 04a (`20261204000100_p07_history_groups`): `history_groups` (+ `created_by_invitation_id`), `history_group_memberships`, `history_group_invitations` (+ `slot_no`, `target_digest_key_id`), `history_group_invitation_revocations`, `membership_notices`, `identity_visibility_settings` (+ `notify_others`), `identity_visibility_setting_events`, `history_group_command_results`, `restore_fence_applied` (+ `'CLIENT_FILE'`/`'FILE_DETACHED'`), `restore_reconciliation_state`, `restore_unresolved_scopes`, `channel_proof_consumptions` (+ `'INTAKE_DRAFT'`); `IMMUTABLE` функция `p07_identity_lock_key`, `SECURITY DEFINER` функция `p07_read_identity_phone_cell(uuid)` (проверяющая `restore_reconciliation_state`, `restore_unresolved_scopes` и активную привязку / членство / неистёкшее `PENDING`-приглашение с `i.expires_at > clock_timestamp()`), guard-триггеры 04a. **Добавляет триггеры на две существующие таблицы** — `channel_proofs` (`AFTER UPDATE`) и `number_action_proof_uses` (`AFTER INSERT`) — для межсрезовой однократности доказательства; колонки и ограничения существующих таблиц не меняются | Миграции 025/033 не переписываются: только `CREATE TRIGGER` и backfill в новую таблицу; `request_files` и файловый цикл не затрагиваются |
| 037 | Контур 04c (`20261204000200_p07_client_files`): приём, обработка, двухветвевое чтение (`F` и `C`) и открепление (`request_file_client_detachments`) файлов заявок канала (P07-04c). Точный состав задаёт контракт 04c | **`request_files` не меняется** (второй набор пробы уже добавлен в `035`), поэтому третий fingerprint `request_files` не требуется; `P07_TABLES`/`P07_FUNCTIONS` каталога проб обновляются |
| 038 | P07-05a (`20261205000100_p07_notifications`): `identity_notification_settings`, `endpoint_number_prompts`, `notification_attempts`, `notification_outbox_skips`, guard-функции и `p07_endpoint_number_current` ([контракт 05 §6](P07-05-CONTRACT.md#6-ddl)). Маршрут — существующая `request_channel_origins`, отдельной таблицы маршрута нет | Только новые таблицы и функции; DDL на 036/037 не ссылается, код 05a начинается после приёмки кода 04 (D93) |
| 039 | P07-05b (`20261205000200_p07_messages_callback`): `request_messages`, `request_message_payloads`, `callback_requests`, `request_message_tasks`, `inquiry_payloads`, `inquiry_replies` | Только новые таблицы |
| 040 | Конфигурация, публикация и политика приёма (P07-06a, `20261206000100_p07_channel_admin_catalog`): `channel_connection_revisions`, `channel_connection_controls` (maintenance, текущая версия), `customer_channel_options` (+ сидирование `TG`/`VK`/`MAX`), `customer_channel_option_versions` (+ `single_draft` уникальный индекс), `channel_offer_catalog_versions`, `channel_offer_catalog_entries`, `channel_offer_catalog_current`, `channel_policy_versions` (+ `callback_daily_limit` D95), `channel_policy_current`, `channel_admin_command_results` (+ `target_ref`), `channel_proof_admission_records` ([контракт 06 §5.0](P07-06-CONTRACT.md#50-конфигурация-каталог-настройки-040)) | Только новые таблицы; backfill строк управления, начальный пустой каталог и настройки по умолчанию |
| 041 | `channel_capability_evidence`, `channel_check_runs`, `channel_readiness_checks`, `channel_live_acceptance_runs`, `channel_live_acceptances` (P07-06a, `20261206000200_p07_channel_evidence`) | Только новые таблицы |
| 042 | Append-only и guard-триггеры (включая `TRUNCATE` и запечатывание опубликованных каталогов `channel_offer_catalog_entries`), составные FK принадлежности результата прогону и версии конфигурации, каталожные записи и сидирование прав `channels.*` только для `SYSTEM ADMIN`, **поколоночный** ACL контура P07-ADM, колоночные гранты `INSERT`/`UPDATE(state)` на `channel_connections` и проверка `has_table_privilege = false` (включая `MAINTAIN`) (P07-06a, `20261206000300_p07_channel_admin_acl`) | Профиль проб P07, `P07_CATALOG_PIN` и `expectedP07Steps` обновляются в том же срезе |
| 043 | Независимое внеплощадочное дублирование критических событий (P07-STORE, `20261207000100_p07_cloud_event_witness`, D100–D103, D108–D109): таблицы `cloud_witness_profile_revisions`, `cloud_witness_generations`, `cloud_witness_probes`, `cloud_witness_state`, `cloud_witness_command_results` ([контракт P07-STORE §6](P07-STORE-CONTRACT.md#6-ddl-миграции-043-20261207000100_p07_cloud_event_witness)) | Только новые таблицы; синхронное дублирование событий из 04a (`RevocationJournalPort`), P03-04 D и 04c, вкладка CRM и кумулятивный манифест поколений без изменения существующих рабочих хранилищ |
| 044 | Общий runtime канальных адаптеров (`P07-ADAPTER-CORE`, `20261208000100_p07_channel_adapter_runtime`, D104, D106, D108, D114): таблицы `channel_inbox` (с retention/scrub ПД), `channel_permission_events`, `channel_endpoint_permissions`, `channel_living_cards`, `channel_ui_actions`, `channel_intake_builder_states`, дельта `channel_binding_consent_changes` (`ADD COLUMN action` `'GIVEN'|'REVOKED'|'DECLINED'`, nullable `consent_id` для `'DECLINED'`, `CHECK`s, `GRANT SELECT(action), INSERT(action)`), обновление `request_effect_guard()` через `p07_is_isolated_binding_lineage()`, а также аддитивная дельта `D114` (`public_price_estimate_series.fault_id` + `fault_kind`, `pricing_policy_versions.express_threshold_minutes`) ([контракт адаптеров §5.1](P07-ADAPTER-CONTRACT.md#51-миграция-044-20261208000100_p07_channel_adapter_runtime)) | Новые таблицы, функции `channel_inbox_purge_retention`, `channel_intake_builder_scrub_or_delete` и `p07_is_isolated_binding_lineage`, плюс аддитивные дельты `channel_binding_consent_changes` (`DECLINED` в MAX) и расчёта вилки цены / порога `ЭКСПРЕСС` (`D114`); адаптеры TG/VK/MAX опираются на этот срез независимо друг от друга (`D108`) |

**Номер 037 больше не свободен.** Прежняя редакция резервировала его «для среза, который потребует изменения между 04 и 05». Аудит готовности 04 отнёс к нему контур 04c — приём и выдачу файлов заявок канала ([аудит 04](P07-04-AUDIT.md)). Это техническое уточнение объёма, а не новое продуктовое решение: приём файлов остаётся требованием [спецификации 04](P07-04-SPEC.md), меняется только срез, в котором оно реализуется. Причина выделения: F-сессия пронизывает весь файловый цикл, а точная проба схемы `request_files` ([authorization.ts:361-380](../apps/api/src/files/file-lifecycle/authorization.ts#L361)) сравнивает полный набор колонок и ограничений, поэтому расширение существующей relation переводит профиль в `DRIFTED` и роняет приёмку вложений P05. Нумерация 038–044 не сдвигается.

**Документальный номер и физический префикс.** Номера 034–044 в этой таблице — порядковые обозначения срезов, а не имена каталогов: каждый каталог получает хронологический префикс `YYYYMMDDHHMMSS`. Миграции `034` (`20261203000100_p07_channel_link`) и `035` (`20261203000200_p07_preliminary_phone_intake`) уже созданы в репозитории; `036` (`04a`) и `037` (`04c`) получают следующие префиксы после `035`. `038` и `039` (P07-05) уже созданы как `20261205000100_p07_notifications` и `20261205000200_p07_messages_callback`; `040–042` (P07-06a) получают префиксы строго после `039`: `20261206000100`…`20261206000300`; далее следуют `043` (`20261207000100_p07_cloud_event_witness`, P07-STORE) и `044` (`20261208000100_p07_channel_adapter_runtime`, `P07-ADAPTER-CORE` по `D108`). Физический порядок совпадает с документальным. Правило — в [контракте 04 §7.0](P07-04-CONTRACT.md#70-порядок-миграций-физический-префикс-и-каталог-проб); при изменении порядка обязательна синхронная правка всех документов.

**Проверки до приёмки миграций:** чистая установка, upgrade со снимка P05/P06, восстановление с сохранением доказательств, версий и отзывов. Все три пути обязаны дать одинаковые инварианты. Команды: `corepack pnpm run db:test-migrations`, `corepack pnpm run db:test-constraints`, `corepack pnpm run db:deploy`.

**Счётчики миграций и профили допуска.** Тест истории миграций фиксирует число миграций по профилям S0–S3 как исторические значения P05: 21, 22, 23, 24 ([p05-migration-history-integrity.test.ts:20](../apps/api/tests/p05-migration-history-integrity.test.ts#L20)).

### 12.1. Права runtime на таблицы миграций 025–030

Миграция 030 описана как «индексы и ACL для новых таблиц», но до этой правки не содержала ни одного `GRANT`. Это блокировало реализацию: runtime работает под `fixlevelup_runtime` и по правилу проекта **никогда** не получает табличных прав ([migration.sql:540-560](../prisma/migrations/20261123000100_request_intake_foundation/migration.sql#L540)), поэтому без явных колоночных прав первый срез не мог бы ни прочитать, ни записать ни одной строки.

```sql
-- 030 · ACL контура P07-01. Стиль — колоночные права, как в P05.
REVOKE ALL ON foundation.channel_connections, foundation.channel_endpoints,
    foundation.channel_proofs, foundation.phone_identities, foundation.phone_identity_numbers,
    foundation.endpoint_bindings, foundation.identity_activity,
    foundation.request_channel_origins, foundation.request_call_policies
    FROM PUBLIC, fixlevelup_runtime;

GRANT SELECT(id,provider,external_connection_id,environment,state,created_at)
    ON foundation.channel_connections TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,subject,first_seen_at,last_seen_at,state),
      INSERT(id,connection_id,subject,state),
      UPDATE(last_seen_at,state)
    ON foundation.channel_endpoints TO fixlevelup_runtime;

GRANT SELECT(id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
        issued_at,received_at,valid_until,state,consumed_by_request_id),
      INSERT(id,connection_id,endpoint_id,method,number_digest,payload_sha256,sender_link_kind,
        issued_at,received_at,valid_until,state),
      UPDATE(state,consumed_by_request_id)
    ON foundation.channel_proofs TO fixlevelup_runtime;

GRANT SELECT(id,created_at), INSERT(id) ON foundation.phone_identities TO fixlevelup_runtime;

GRANT SELECT(id,identity_id,number_digest,digest_key_id,valid_from,valid_to,ended_reason),
      INSERT(id,identity_id,number_digest,digest_key_id,number_key_id,number_nonce,
        number_cipher,number_tag,aad_context),
      UPDATE(valid_to,ended_reason)
    ON foundation.phone_identity_numbers TO fixlevelup_runtime;
-- Чтение зашифрованной телефонной ячейки (`number_key_id`, `number_nonce`, `number_cipher`, `number_tag`, `aad_context`)
-- выполняется runtime не напрямую, а через `SECURITY DEFINER` функцию `foundation.p07_read_identity_phone_cell(uuid)`
-- (добавлена в `036`, проверяет `restore_reconciliation_state`, `restore_unresolved_scopes` и активную привязку / членство / `PENDING` приглашение с `i.expires_at > clock_timestamp()`).

GRANT SELECT(id,endpoint_id,identity_id,binding_version,state,bound_at,revoked_at,revoke_reason,
        cross_channel_mode,cross_channel_basis,cross_channel_consent_id),
      INSERT(id,endpoint_id,identity_id,binding_version,state,
        cross_channel_mode,cross_channel_basis,cross_channel_consent_id),
      -- The mode is part of the binding's identity (026 guard): it is written once
      -- and never updatable, so the grant does not include it either.
      UPDATE(state,revoked_at,revoke_reason)
    ON foundation.endpoint_bindings TO fixlevelup_runtime;

GRANT SELECT(identity_id,last_qualified_at),
      INSERT(identity_id,last_qualified_at),
      UPDATE(last_qualified_at)
    ON foundation.identity_activity TO fixlevelup_runtime;

GRANT SELECT(request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id,created_at),
      INSERT(request_id,provider,connection_id,endpoint_id,identity_id,proof_id,consent_id,binding_id)
    ON foundation.request_channel_origins TO fixlevelup_runtime;

GRANT SELECT(request_id,mode,source,event_id,created_at),
      INSERT(request_id,mode,source,event_id)
    ON foundation.request_call_policies TO fixlevelup_runtime;
```

Правила, которые эти права выражают:

| Таблица | Что runtime **не может** | Почему |
|---|---|---|
| `channel_proofs` | вставить строку сразу `CONSUMED` | `INSERT` не включает `consumed_by_request_id`; погашение только через `UPDATE` |
| `phone_identity_numbers` | удалить период или изменить digest | `DELETE` не выдан; `UPDATE` ограничен закрытием периода |
| `endpoint_bindings` | удалить привязку | отзыв — `UPDATE state`, а не `DELETE` (append-only история) |
| `request_channel_origins` | изменить происхождение | только `SELECT`/`INSERT` |
| `request_call_policies` | изменить политику звонка | только `SELECT`/`INSERT` |
| все | `TRUNCATE` | не выдан ни одной таблице |

**Про `channel_endpoints.subject`.** `UPDATE` не включает `subject`: неизменяемый ID аккаунта платформы не может быть переписан после создания. Смена `subject` — это новый endpoint, а не правка существующего.

**Про `channel_proofs.received_at`.** Колонка входит в `INSERT` и в `SELECT`, но не в `UPDATE`: время приёма — факт, а не состояние.

### 12.2. Права на новые колонки существующих таблиц

Миграции 026 и 028 добавляют колонки в таблицы P05, у которых права уже выданы **поимённо**. Колоночный грант не расширяется сам по себе: `GRANT INSERT(a,b,c)` не даёт права вставлять `d`. Без отдельного гранта штатная запись канального согласия и события актора `C` падает на `42501`.

```sql
-- 026 · новые колонки согласий.
GRANT SELECT(channel_endpoint_id), INSERT(channel_endpoint_id)
    ON foundation.consent_records TO fixlevelup_runtime;

-- 028 · новые колонки событий.
GRANT SELECT(actor_channel_endpoint_id), INSERT(actor_channel_endpoint_id)
    ON foundation.request_events TO fixlevelup_runtime;
```

Почему `UPDATE` не выдаётся ни там, ни там:

| Колонка | Почему только `SELECT`/`INSERT` |
|---|---|
| `consent_records.channel_endpoint_id` | согласие append-only: отзыв — новая строка, а не правка владельца |
| `request_events.actor_channel_endpoint_id` | событие неизменяемо после записи; смена актора переписала бы историю |

Проверка: тест под ролью `fixlevelup_runtime` (не под владельцем схемы) вставляет канальное согласие и событие `C` — оба обязаны пройти. Отдельный тест пытается обновить эти колонки и ожидает `42501`. Проверка под владельцем схемы здесь бесполезна: владелец обходит гранты.

**Эти же права нужны профилю допуска P07.** Профиль проверяет не только наличие таблиц, но и отсутствие табличных прав у runtime; тест `db:test-constraints` обязан это подтверждать.

**Эти значения не меняются.** Поднимать 21→27 и так далее нельзя: профили S0–S3 описывают состояние P05 на момент его приёмки, и их изменение означало бы переписывание исторического доказательства. Вместо этого вводится отдельный профиль допуска P07:

| Профиль | Что означает | Ожидаемое число миграций |
|---|---|---|
| `S0`–`S3` | Исторические профили P05, не меняются | 21 / 22 / 23 / 24 |
| `P07` | Схема после срезов P07, продолжает S3 | 24 + число миграций P07, добавленных к моменту прогона |

1. Исторический прогон S0–S3 разворачивает каждый профиль на его точном срезе и сохраняет прежние списки, отпечатки структуры и определения функций. Цепочка P07 включает точный префикс S3 и явный список добавленных миграций.
2. Для схемы P07 добавить отдельную физическую проверку, по образцу `probeP05Layer`. Она проверяет ожидаемые таблицы, ограничения, ACL, триггеры и определения функций P07, включая новые версии `consent_records_guard` и `request_effect_guard`. Проверка migration history и проверка физической схемы обязательны вместе. Файлы текущих точек подключения — [runtime readiness](../apps/api/src/infrastructure/database/runtime-database.ts#L100) и [migration harness](../packages/database-tooling/scripts/test-migrations.mjs#L497).
3. Изолированная композиция T на схеме P07 использует новый профиль при допуске штатных маршрутов P05 и чтений P06. На базе точного S3 продолжает использоваться прежний S3. Неизвестная история или несовпадение физической схемы закрывают допуск. CI прогоняет чистую установку P07, upgrade точного S3 и restore в изолированной БД. Для чистой и обновлённой схемы проверяются запуск приложения, совместимость F/S и P06, а также отказ допуска при дрейфе guard или ACL.

---

## 13. Расхождения, требующие правки затронутых контрактов

Ядро не переписывает чужие документы, но фиксирует расхождения, которые обязаны быть закрыты вместе со срезом.

| Где | Суть | Что делать |
|---|---|---|
| [p05.ts:765](../packages/p03-contracts/src/p05.ts#L765) | `decodeP05PreferredVisit` допускает одно окно длиной до 14 суток, а канал — до 7 окон по ≤ 8 часов. Это разные политики одного поля `preferred_windows` | P05 не менять. Ограничения канала проверяются в `p07.ts` и в сервисе; различие фиксируется в [P05-WIRE](P05-WIRE.md) |
| [registry/store.ts:47](../apps/api/src/requests/registry/store.ts#L47) | В ветви F есть `r.version <= request.row_version`; в третьей ветви он избыточен, но нужен для паритета | Включить в третью ветвь, см. §9.5 |
| [effects.ts:22](../apps/api/src/requests/intake/effects.ts#L22) | Канонический интент строится из проводного тела, что ломает законный повтор `C` после смены доказательства | Отдельный стабильный интент для `C`, см. §7.2 |
| `consent_records` | Платформенное согласие не выражается прежней формой строки: `session_id NOT NULL` и `source IN ('FORM')` | **Одна таблица, две ветви** — см. §3.1–§3.4. Отдельная таблица отклонена решением D4. `session_id` становится nullable, добавляются `channel_endpoint_id` и `source='CHANNEL'` |

---

## 14. Границы ядра

Не входит в ядро и остаётся в подэтапах: группы и членство (P07-04), приглашения (P07-04), переписка и обратный звонок (P07-05), административный контур и публикация канала (P07-06), правила платформ (адаптеры).

Не входит в P07 вообще: визиты (P09B), сметы (P11A), live-подключение MAX (P07-MAX-LIVE), производственные данные.

---

## 15. Тесты ядра

| Тест | Что доказывает |
|---|---|
| `p07-identity-unit.test.ts` | Нормализация номера, digest, различение пяти сущностей, запрет вывода права из принадлежности |
| `p07-identity-db.test.ts` | Частичные уникальные индексы: один открытый период на номер и на идентичность; отказ второго открытия |
| `p07-proof-db.test.ts` | Время приёма внутри зафиксированного окна, чужой endpoint, `SYNTHETIC_TEST` вне синтетики, расход доказательства. Отдельный сценарий проверяет обработку принятого доказательства после окончания окна и отказ для просроченного при первом приёме |
| `p07-consent-db.test.ts` | `GIVEN` только на текущей версии документа; ветвь `FORM` ведёт себя как прежде; ветвь `CHANNEL` требует активной привязки; согласие нельзя перенести между владельцами (`owner_exactly_one`); отзыв и отсутствие двойного отзыва |
| `p07-effect-guard-db.test.ts` | Третья форма `CreateRepair`: отсутствие происхождения, телефонной строки, лишней политики звонка, несовпадение платформы — каждая по отдельности отвергается |
| `p07-workflow-compat.test.ts` | Защитный тест вместо версионирования (решение D5): `decide()` не выдаёт строку `C` для актора `F`/`S` ни при каком статусе; добавление строки `C` не меняет классификацию существующих ячеек. Тест падает, если кто-то расширит `actors` строки P05 |
| `p07-client-status-unit.test.ts` | Полнота `CLIENT_STATUS_MAP` против `ALL_STATUSES`; неизвестный статус → `UNKNOWN` |
| `p07-call-policy-unit.test.ts` | `DO_NOT_CALL` блокирует; `UNSPECIFIED` без `GIVEN` не разрешает; отсутствие строки не меняет P05 |

Пропуск теста не считается прохождением. Интеграционные тесты требуют отдельной PostgreSQL и явного opt-in.
