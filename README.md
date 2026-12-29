# BB Voice Alerts

Плагин для **[BB](https://getbb.app)**, который озвучивает на Linux только те события, где реально нужно внимание человека — локальным офлайн-движком **[Piper TTS](https://github.com/OHF-Voice/piper1-gpl)** на CPU, без облачных API, ключей и фонового жора памяти.

Изначально создан для работы с BB на **Linux / Hyprland / PipeWire / swaync**, чтобы избавиться от шумных уведомлений о промежуточных шагах субагентов и вместо абстрактного «дзынь» слышать голосом, что именно произошло.

---

## Что умеет плагин

- **Фильтрует шум, озвучивает главное:**
  - **Вопросы и запросы подтверждения** (`interaction.pending`) — говорит, в каком чате агент задал вопрос или ждёт аппрува плана/команды/файлов.
  - **Ошибки** (`thread.failed`) — сразу предупреждает, что чат упал с ошибкой.
  - **Завершение обычных корневых чатов** (`thread.idle` при `parentThreadId === null`) — сообщает о завершении работы. Дочерние треды (воркеры/субагенты) и `side-chat` при `idle` молчат.
- **Инструмент `voice_alert` для самих агентов:**
  - Агент может сам озвучить короткую осмысленную фразу: *«Собрал релиз, тесты зелёные — глянь diff»*.
  - Если агент уже вызвал `voice_alert` в этом ходу, последующий `thread.idle` не будет дублировать фразу общим «Чат завершил работу».
- **Аккуратный звук на PipeWire / ALSA:**
  - Перед фразой в тот же WAV-поток добавляется **180 мс тишины** (пробуждает аудиокарту/PipeWire, чтобы не глоталось начало фразы), мягкий **двухтоновый «дзынь» (240 мс)** и короткая пауза **140 мс**.
  - Очередь воспроизведения (FIFO) — два агента никогда не заговорят одновременно хором.
  - Если вы уже открыли тред (`experimental_thread.read`), ещё не проигранные автоматические оповещения для него снимаются из очереди.
  - Перед синтезом автоматически вырезаются блоки кода, URL, длинные пути, `@thread:...` и лишний Markdown.
- **Уважает «Не беспокоить» в `swaync`:**
  - Перед озвучкой проверяет `swaync-client -D` (если включён DND — молчит; поведение настраивается).
- **Ноль RAM в простое:**
  - `piper` запускается на момент синтеза (~0.5 сек на CPU) и сразу освобождает память.

---

## Как это устроено

```text
BB events (interaction.pending / thread.failed / root thread.idle)
  │
  ├──► speech-text.ts   ── очистка Markdown/кода/URL и формирование короткой фразы
  │
  └──► tts-runner.ts    ── FIFO-очередь, дедупликация, проверка swaync DND
         │
         ├──► piper (ONNX, CPU) ── генерация временного WAV
         ├──► wav-chime.ts      ── вклейка 180мс тишины + «дзынь» + 140мс паузы + речь
         └──► pw-play / paplay / aplay ── воспроизведение и удаление временного WAV

Agent tool (`voice_alert`) / CLI (`bb voice-alerts ...`) ──► в ту же очередь
```

Структура проекта:
- `server.ts` — точка входа BB-плагина: настройки, подписки на события, инструмент `voice_alert`, инструкции агентам и CLI `bb voice-alerts`.
- `speech-text.ts` — чистая логика очистки текста, форматирования фраз и фильтрации корневых/дочерних тредов.
- `tts-runner.ts` — очередь речи, запуск `piper` и аудиоплеера, проверка DND (`swaync-client -D`).
- `wav-chime.ts` — парсер/кодер 16-bit PCM WAV и синтез мягкого гармонического «дзынь» без внешних аудиофайлов и зависимостей.
- `skills/voice-alerts/SKILL.md` — документация плагина, автоматически подключаемая агентам BB.
- `scripts/install-piper.sh` — скрипт установки `piper-tts` и скачивания голосовой модели.
- `server.test.ts` — юнит-тесты на Vitest и `@get-bb/plugin-sdk/testing`.

---

## Требования

- **Linux** с установленным `pw-play` (PipeWire), `paplay` (PulseAudio) или `aplay` (ALSA).
- **`uv`** или **`python3`** (для установки локального `piper-tts`).
- **BB** `>= 0.52`.
- Опционально: `swaync` (`swaync-client`) для автоматического учёта режима «Не беспокоить».

---

## Быстрый старт (2 минуты)

### 1. Установите локальный Piper и голосовую модель

По умолчанию используется русский голос **`ru_RU-ruslan-medium`** (~61 МБ ONNX):

```sh
curl -fsSL https://raw.githubusercontent.com/VyacheslavTeplyakov/bb-plugin-voice-alerts/main/scripts/install-piper.sh | bash
```

Или, если вы уже клонировали репозиторий:

```sh
./scripts/install-piper.sh
# или с другим голосом, например:
./scripts/install-piper.sh ru_RU-dmitri-medium
./scripts/install-piper.sh ru_RU-irina-medium
```

Скрипт создаст изолированное окружение в `~/.local/share/bb-voice-alerts/venv` и скачает модель в `~/.local/share/bb-voice-alerts/models/`.

### 2. Установите плагин в BB

Напрямую из GitHub:

```sh
bb plugin install https://github.com/VyacheslavTeplyakov/bb-plugin-voice-alerts
```

Или с привязкой к релизу по semver:

```sh
bb plugin install git:https://github.com/VyacheslavTeplyakov/bb-plugin-voice-alerts.git@^0.1.0
```

*(Для локальной разработки из клонированной папки: `bb plugin install .`)*

### 3. (Рекомендуется) Приглушите шум встроенных уведомлений BB

Чтобы стандартные десктопные всплывашки BB не сыпались на каждый промежуточный ход, но продолжали приходить на вопросы, аппрувы и ошибки:

```sh
bb plugin config push-notifications set defaultLevel input-only
bb plugin config push-notifications set childLevel input-only
```

### 4. Проверьте работу

```sh
bb voice-alerts status
bb voice-alerts test
```

Вы услышите короткий «дзынь» и тестовую фразу голосом Руслана.

---

## Команды CLI

```sh
bb voice-alerts status [--json]              # статус, пути к Piper/модели, состояние swaync DND
bb voice-alerts test [--force]               # проиграть тестовую фразу
bb voice-alerts say "Текст" [--force]        # озвучить произвольную фразу (--force игнорирует DND)
bb voice-alerts mute                         # временно выключить озвучку глобально
bb voice-alerts mute --thread <threadId>     # замьютить конкретный тред
bb voice-alerts unmute [--thread <threadId>] # включить обратно
```

---

## Настройки

Все параметры доступны в **BB → Settings → Installed plugins → Voice Alerts** или через CLI `bb plugin config voice-alerts set <ключ> <значение>`:

| Параметр | По умолчанию | Описание |
|---|---|---|
| `enabled` | `true` | Главный выключатель плагина |
| `speakRootIdle` | `true` | Озвучивать завершение обычных корневых чатов (без `parentThreadId`) |
| `speakInteractions` | `true` | Озвучивать вопросы, аппрувы и формы (`interaction.pending`) |
| `speakFailures` | `true` | Озвучивать ошибки (`thread.failed`) |
| `playChime` | `true` | Добавлять короткий «дзынь» перед голосом (180 мс тишины для пробуждения звука остаются всегда) |
| `respectSwayncDnd` | `true` | Молчать, если `swaync-client -D` возвращает `true` |
| `piperBin` | `~/.local/share/bb-voice-alerts/venv/bin/piper` | Путь к бинарнику `piper` |
| `modelPath` | `~/.local/share/bb-voice-alerts/models/ru_RU-ruslan-medium.onnx` | Путь к `.onnx` модели Piper |
| `volume` | `0.9` | Громкость воспроизведения (`0.1` .. `1.5`) |
| `lengthScale` | `1.0` | Темп речи (`0.5` — быстрее, `1.5` — медленнее) |
| `maxChars` | `220` | Максимальная длина озвучиваемого текста (`40` .. `500`) |

Примеры быстрой подстройки:

```sh
# Сделать голос чуть быстрее и тише
bb plugin config voice-alerts set lengthScale 0.92
bb plugin config voice-alerts set volume 0.8

# Переключиться на другой голос Piper (после скачивания через install-piper.sh)
bb plugin config voice-alerts set modelPath "~/.local/share/bb-voice-alerts/models/ru_RU-irina-medium.onnx"

# Выключить «дзынь», оставив только голос
bb plugin config voice-alerts set playChime false
```

---

## Инструмент для агентов (`voice_alert`)

Плагин регистрирует нативный инструмент `voice_alert` (с `experimental_alwaysListed: true`) и короткую инструкцию для агентов:
- Агенты вызывают `voice_alert({ message, priority })` только когда реально нужно внимание пользователя (задача готова к приёмке, нужна развилка или ответ), и **не** вызывают его при промежуточных передачах работы другим тредам.
- Повторная автоматическая озвучка `thread.idle` в этом же ходу подавляется, чтобы не было двойных сообщений.

---

## Разработка и тестирование

```sh
npm install
npm run typecheck
npm test
bb plugin doctor
bb plugin build
```

Для живого цикла разработки после `bb plugin install .`:

```sh
bb plugin dev
```

---

## Лицензия

[MIT](LICENSE)
