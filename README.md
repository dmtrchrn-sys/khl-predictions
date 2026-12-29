# Битва прогнозов КХЛ · 2.2

Мобильная игра для небольшого круга участников. Сезон 2026/2027, часовой пояс Europe/Moscow.

[Открыть приложение](https://dmtrchrn-sys.github.io/khl-predictions/) · [Карта проекта и серверные зависимости](docs/CODEX.md) · [Инструкции для Codex](AGENTS.md)

## Продолжить в Codex

Используй репозиторий `dmtrchrn-sys/khl-predictions` и базовую ветку `main`. Для локальной работы можно открыть корневую папку клона.

```sh
git clone https://github.com/dmtrchrn-sys/khl-predictions.git
cd khl-predictions
node --check app.js
node tests/smoke.cjs
```

Стартовое задание для первой сессии

> Прочитай AGENTS.md, README.md и docs/CODEX.md. Проверь текущую ветку и запусти автономные тесты. Кратко сообщи, что работает и какие подключения есть. Пока ничего не меняй и не публикуй.

## Запуск

Из корня запусти `python3 -m http.server 8000 --bind 127.0.0.1` и открой [локальную страницу](http://127.0.0.1:8000/). В Windows можно заменить python3 на py. Сборщик и npm install не нужны. Для работы с настоящими данными требуется доступ к CDN jsDelivr и Supabase. **Локальная страница подключена к действующей игре.** Для тестирования без сети и записи используй проверки ниже.

## Проверки

1. `node --check app.js` и `node tests/smoke.cjs` проверяют синтаксис, привязки HTML, манифест, московскую дату, фазы, блокировку правки, пояснения очков и VS. Нужен только Node.js. Проверено на Node 24.
2. Для проверки в Chromium один раз установи Playwright в отдельное окружение. Установка требует сети. Сами тесты работают без подключения к игре.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install playwright
python -m playwright install chromium
python tests/layout.py
```

В PowerShell окружение активируется командой `.\.venv\Scripts\Activate.ps1`. Если Chromium уже установлен, можно задать CHROMIUM_PATH с путём к исполняемому файлу. Для снимков задай KHL_SHOTS, например `KHL_SHOTS=/tmp/khl-shots python tests/layout.py` в Bash.

Тест открывает пять разделов на ширинах 320, 375, 390, 430 и 1366 px с вымышленными участниками и матчами, проверяет переполнение и ошибки страницы. При изменении функции запуска обнови тестовый перехват init. Тест не проверяет реальные ответы API, Safari и качество дизайна.

3. [tests/scoring.sql](tests/scoring.sql) — отдельный запрос SELECT для существующей функции Supabase. Нужен доступ к SQL проекта. Ожидаются 12 строк с ok = true. Прогнозы участников не читаются и не изменяются.
