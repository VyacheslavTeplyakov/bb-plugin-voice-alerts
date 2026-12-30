# BB Voice Alerts

Плагин для **[BB](https://getbb.app)**, который разделяет фоновые «дзынь»-сигналы и настоящие голосовые сообщения на Linux через локальный офлайн-движок **[Piper TTS](https://github.com/OHF-Voice/piper1-gpl)** на CPU — без облачных API, ключей и фонового жора памяти.

Изначально создан для работы с BB на **Linux / Hyprland / PipeWire / swaync**: когда ведущий чат делегирует задачи воркерам и уходит в ожидание, система не орёт голосом «чат завершил работу» — вместо этого играет только короткий мягкий «трунь», а **голос вызывает сам агент** инструментом `voice_alert`, когда задача действительно сделана или нужна помощь человека.

---

## Что умеет плагин

- **Никакого автоматического голосового спама:**
  - Автоматические события (`thread.idle`, `interaction.pending`, `thread.failed`) **никогда не включают голос** — проигрывается только короткий мягкий звуковой «трунь» (настраивается: `all` / `root` / `off`, с защитой от серии повторных «дзынь» в пределах 2 секунд).
- **Голосом управляет сам агент (`voice_alert`):**
  - Агент вызывает `voice_alert({ message, priority })` только когда реально нужно внимание человека: задача целиком готова к приёмке, нужно решение/ответ или возник блокер.
  - Если агент делегировал работу другому треду и ждёт ответа — он не вызывает `voice_alert`.
  - Если агент вызвал `voice_alert` в текущем ходу, лишний «трунь» на `thread.idle` в конце этого же хода не дублируется.
- **Аккуратный звук на PipeWire / ALSA:**
  - Перед голосом в тот же WAV-поток вклеивается **180 мс тишины** (пробуждает аудиокарту/PipeWire, чтобы не глоталось начало фразы), мягкий **двухтоновый «дзынь» (240 мс)** и пауза **140 мс**.
  - Очередь воспроизведения (FIFO) — два агента никогда не заговорят одновременно хором.
  - Перед синтезом автоматически вырезаются блоки кода, URL, длинные пути, `@thread:...` и лишний Markdown.
- **Уважает «Не беспокоить» в `swaync`:**
  - Перед звуком и голосом проверяет `swaync-client -D` (если включён DND — молчит; поведение настраивается).
- **Ноль RAM в простое:**
  - Для «трунь» `piper` вообще не запускается (<1 мс генерации PCM в памяти); для речи `piper` запускается только на момент синтеза (~0.5 сек на CPU) и сразу освобождает память.

---

## Как это устроено

```text
Agent tool (`voice_alert`) / CLI (`bb voice-alerts say|test`)
  │
  ├──► speech-text.ts   ── очистка Markdown/кода/URL и обрезка по границе фразы
  └──► tts-runner.ts    ── FIFO-очередь, дедупликация, проверка swaync DND
         ├──► piper (ONNX, CPU) ── генерация временного WAV
         ├──► wav-chime.ts      ── 180мс тишины + «дзынь» + 140мс паузы + речь
         └──► pw-play / paplay / aplay ── воспроизведение и удаление WAV

BB events (`thread.idle` / `interaction.pending` / `thread.failed`)
  └──► wav-chime.ts (chime-only WAV, без Piper) ──► та же очередь и DND
```

Структура проекта:
- `server.ts` — точка входа BB-плагина: настройки, «трунь» на событиях, инструмент `voice_alert`, инструкции агентам и CLI `bb voice-alerts`.
- `speech-text.ts` — очистка текста от кода/Markdown/URL и аккуратная обрезка.
- `tts-runner.ts` — FIFO-очередь аудио, запуск `piper` и `pw-play`/`paplay`/`aplay`, проверка `swaync` DND.
- `wav-chime.ts` — парсер/кодер 16-bit PCM WAV и синтез мягкого «трунь» (отдельно и перед речью) без внешних аудиофайлов.
- `skills/voice-alerts/SKILL.md` — документация плагина для агентов BB.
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

Или с другим голосом (если клонировали репозиторий):

```sh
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
bb plugin install git:https://github.com/VyacheslavTeplyakov/bb-plugin-voice-alerts.git@^0.2.0
```

*(Для локальной разработки из клонированной папки: `bb plugin install .`)*

### 3. (Рекомендуется) Настройте встроенные уведомления BB

Чтобы стандартные десктопные всплывашки BB не сыпались на каждый промежуточный ход, но приходили на вопросы, аппрувы и ошибки:

```sh
bb plugin config push-notifications set defaultLevel input-only
bb plugin config push-notifications set childLevel input-only
```

### 4. Проверьте работу

```sh
bb voice-alerts status
bb voice-alerts chime   # только «трунь»
bb voice-alerts test    # «трунь» + тестовая фраза Руслана
```

---

## Команды CLI

```sh
bb voice-alerts status [--json]              # статус, режим, пути к Piper/модели, состояние DND
bb voice-alerts test [--force]               # проиграть тестовую голосовую фразу
bb voice-alerts chime [--force]              # проиграть только «трунь» без голоса
bb voice-alerts say "Текст" [--force]        # озвучить произвольную фразу (--force игнорирует DND)
bb voice-alerts mute                         # выключить плагин глобально
bb voice-alerts mute --thread <threadId>     # замьютить конкретный тред
bb voice-alerts unmute [--thread <threadId>] # включить обратно
```

---

## Настройки

Все параметры доступны в **BB → Settings → Installed plugins → Voice Alerts** или через `bb plugin config voice-alerts set <ключ> <значение>`:

| Параметр | По умолчанию | Описание |
|---|---|---|
| `enabled` | `true` | Главный выключатель плагина |
| `chimeOnIdle` | `"all"` | Звуковой «трунь» (без голоса) при завершении задач: `"all"`, `"root"` или `"off"` |
| `playChime` | `true` | Добавлять короткий «дзынь» перед голосом (180 мс тишины для пробуждения звука остаются всегда) |
| `respectSwayncDnd` | `true` | Молчать, если `swaync-client -D` возвращает `true` |
| `piperBin` | `~/.local/share/bb-voice-alerts/venv/bin/piper` | Путь к бинарнику `piper` |
| `modelPath` | `~/.local/share/bb-voice-alerts/models/ru_RU-ruslan-medium.onnx` | Путь к `.onnx` модели Piper |
| `volume` | `0.9` | Громкость воспроизведения (`0.1` .. `1.5`) |
| `lengthScale` | `1.0` | Темп речи (`0.5` — быстрее, `1.5` — медленнее) |
| `maxChars` | `220` | Максимальная длина озвучиваемого текста (`40` .. `500`) |

Примеры быстрой подстройки:

```sh
# Оставить «трунь» только для корневых чатов (или вообще выключить: off)
bb plugin config voice-alerts set chimeOnIdle root

# Сделать голос чуть быстрее и тише
bb plugin config voice-alerts set lengthScale 0.92
bb plugin config voice-alerts set volume 0.8

# Переключиться на другой голос Piper
bb plugin config voice-alerts set modelPath "~/.local/share/bb-voice-alerts/models/ru_RU-irina-medium.onnx"
```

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
