# Очередь озвучки ответов — план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ответы всех сессий читаются по очереди, с постоянным номером сессии.

**Architecture:** каждая сессия кладёт ответ отдельным файлом в `listener/sessions/say/`;
слушатель берёт самый старый, удаляет, читает с префиксом `Session n:`. Номер сессии —
поле `n` в её `sessions/<id>.json`, постоянное.

**Tech Stack:** Python 3.11 (listener), TypeScript-мод Claude Code (`claude plugin test mod`).

**Spec:** `docs/superpowers/specs/2026-11-30-voice-reply-queue-design.md`

## Global Constraints

- Имя файла очереди: `<ms, 13 цифр, с ведущими нулями>-<id>.json`, содержимое `{"text": str, "n"?: int}`.
- Префикс: `Session {n}: {text}`; `n` пишется, только если живых сессий с модом больше одной.
- `say_ttl_sec` = 300 (ключ `config.json`); недописанный файл ждёт 2 с, потом выбрасывается.
- Голосовые номера 1–99; горячие клавиши панели 1–9.
- Только Windows; CI: `python listener/listen.py --selftest` с одним numpy.

## Review Focus

- Фраза активации в тот же блок, что и готовый ответ: фраза важнее (главный цикл сначала проверяет её) — ручная проверка, цикл без микрофона не гоняется.
- «Клод, сессия двадцать два» не должна сработать как «двадцать» — длинная фраза проверяется первой (selftest `heard`).
- Пустой/недописанный файл очереди не ломает порядок — selftest.
- Две сессии стартовали разом с одним `n` — позже стартовавшая уступает (тест мода).
- Сессия со старым модом (нет `n`) видна в списке как `0.` до её перезапуска — принято.

---

### Task 1: очередь и числительные в слушателе

**Files:** Modify `listener/listen.py` (DEFAULTS, `command_phrases`, `heard_phrase`, `speak`, `run_mic`, `selftest`, docstring).

**Interfaces:**
- Produces: `next_reply(spool=SAY_DIR, ttl=300, now=None) -> str | None`; `number_words(n: int) -> str` (1–99);
  `speak(...)` возвращает `True`, если речь оборвали; строка `{"status": "speaking", "said": str}`.

- [ ] Тесты в `selftest()`: порядок (две записи, старшая первой), протухание (старше 300 с — нет),
  префикс (`"Session 1: First."`, без `n` — без префикса), недописанный файл ждёт и выбрасывается
  через 2 с, `command_phrases()["клод сессия двадцать три"] == {"cmd": "session", "n": 23}`,
  `heard([(True, "клод сессия двадцать два")]) == ["клод сессия двадцать два"]`.
- [ ] Прогнать `python listener/listen.py --selftest` — падает.
- [ ] Реализовать; главный цикл: фраза/кнопка → запись, иначе `last_said` (повтори) или `next_reply`;
  оборванная речь очищает очередь (`while next_reply(...): pass`). Файлы `say`/`said` убрать.
- [ ] `--selftest` и `py_compile` — `selftest ok`.
- [ ] Commit.

### Task 2: номера и очередь в моде

**Files:** Modify `mod/hooks/register.tsx`, `mod/types/index.d.ts` (`VoiceSession.n`), `mod/hooks/register.test.ts`.

**Interfaces:**
- Consumes: формат файла очереди и строки `speaking` из Task 1.
- Produces: `Entry.n`; `ownNumber($) -> Promise<number>`; `queueSpeech($, text, named: boolean)`.

- [ ] Тесты: ответ одной сессии — `{text}` в `/listener/sessions/say/0000000001000-self.json`;
  при второй живой — `{text, n}`; номер сохраняется после перезагрузки; при совпадении уступает
  сессия с большим `since`; список и `/claude-voice-to n` — по `n`; «нет сессии 7» называет открытые номера.
- [ ] `claude plugin test mod` — падают.
- [ ] Реализовать: `heartbeat` пишет `n`; сортировка по `n`; выбор по `n`; `turn.complete` и `sayAloud`
  через `queueSpeech`; полоса берёт `said` из строки слушателя.
- [ ] `claude plugin test mod` — зелёные. Commit.

### Task 3: документация, CI, PR

- [ ] README «Озвучка ответов», «В какую сессию идёт голос», таблица команд (1–99), ключ `say_ttl_sec`;
  SPEC: таблица команд, схема, каналы, протокол `speaking`, реестр (`n`, `say/`), порядок списка.
- [ ] Commit, push, PR в `master`, CI зелёный.
