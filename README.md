# Sniper Shot — Polymarket BTC Up/Down trading bot

Автоматический торговый бот для краткосрочных бинарных рынков Polymarket
(«BTC Up/Down 5M», «15M», ETH-варианты и близкие к ним). Несколько независимых
стратегий работают в одном процессе, пишут предсказания и сделки в локальный
стор и вьюшатся через веб-дашборд.

> ⚠️ Это исследовательский/учебный проект. Репозиторий публикуется для
> разбора архитектуры и бэктеста. **Никаких гарантий прибыли.** Торговля на
> реальные деньги — на ваш страх и риск.

---

## Что внутри

```
sniper-bot/
├── bot/                     стратегии и исполнение ордеров
│   ├── sniper_bot.py        базовая стратегия «снайпер» (dry-run логика)
│   ├── sniper_m5.py         5M snipe: вход за 10–35 сек до резолва, GBM-prob vs ask
│   ├── scalper_15m.py       скальпер на 15M сессиях (maker/taker, Kelly-sizing)
│   ├── scalper_live.py      live-runner 15M BTC
│   ├── scalper_live_eth.py  live-runner 15M ETH
│   ├── prophet_btc_m5.py    долгосрочная модель-оракул для 5M BTC
│   ├── prophet_model.py     Prophet-ядро
│   ├── prophet_calibration.py
│   ├── live_bot.py          универсальный live-runner для sniper-стратегий
│   ├── joystick.py          ручной «джойстик»: quick-buy/quick-sell
│   ├── joystick_live.py     live версия джойстика
│   ├── order_executor.py    субпроцесс-обёртка над py-clob-client
│   ├── _submit_order.py     изолированный submitter (отделён из-за SOCKS)
│   ├── trade_logger.py      запись сделок в JSON
│   ├── grid_search.py       параметрический перебор для бэктеста
│   └── backtest.py          бэктест по записанным сессиям
│
├── collector/               сбор маркетдаты и цен
│   ├── main.py              главный loop: Chainlink + CLOB + маркеты
│   ├── chainlink_ws.py      подписка на Chainlink (BTC/USD, ETH/USD)
│   ├── clob_poller.py       бук Polymarket (bid/ask/last/mid)
│   ├── market_finder.py     открытие активных 5M/15M маркетов
│   ├── binance_extras.py    вспомогательные фиды c Binance
│   └── session_writer.py    сессии пишутся в data/sessions/*.json
│
├── analyzer/                пост-анализ записанных сессий
│   ├── sniper_analysis.py   edge, win-rate, EV по окнам t_offset
│   ├── reversal_stats.py    статистика разворотов в последние N сек
│   ├── latency_bench.py     бенч латентности сбора
│   ├── fair_price_model.py  GBM-оценка fair price
│   └── fee_calculator.py    комиссии Polymarket (taker 2% на лег)
│
├── dashboard/               Flask-веб-интерфейс
│   ├── server.py            API + SSE + страницы
│   ├── app.js               фронт (Vanilla JS + Lightweight Charts)
│   ├── prophet_routes.py    эндпоинты модели Prophet
│   ├── sniper_m5_routes.py  эндпоинты snapshot sniper-m5
│   ├── index.html / style.css
│   └── static/              дублирует JS/CSS (исторически)
│
├── requirements.txt
├── setup_keys.py            генерирует CLOB_API_KEY/SECRET/PASSPHRASE по PK
├── test_connection.py       проверка доступа к Polymarket CLOB
├── .env.example             шаблон переменных окружения
├── LICENSE                  MIT
└── README.md
```

---

## Стратегии

| Имя              | Окно   | Идея                                                                                     | Режимы          |
| ---------------- | ------ | ---------------------------------------------------------------------------------------- | --------------- |
| `sniper_m5`      | 5 мин  | В последние 10–35 сек σ·√τ → 0, GBM-prob концентрируется у 0/1, рынок лагает             | paper / live    |
| `scalper_15m`    | 15 мин | Заход под GBM-edge + порог maker/taker, Kelly-sizing, выход по вероятности               | paper / live    |
| `scalper_live`   | 15 мин | Live-обёртка над `scalper_15m` для BTC                                                   | live            |
| `scalper_live_eth` | 15 мин | То же для ETH                                                                          | live            |
| `prophet_btc_m5` | 5 мин  | Прогноз спот-цены BTC через Prophet → implied resolve-probability                        | predictor       |
| `joystick`       | —      | Ручной «выстрел» с дашборда: bracket-ордер quick-buy / quick-sell                        | paper / live    |

Общее ядро — `bot/order_executor.py`, который запускает
`bot/_submit_order.py` в изолированном subprocess'е (чтобы SOCKS-прокси
не контаминировал основной collector-процесс с Binance WS).

---

## Быстрый старт

```bash
git clone https://github.com/<your-handle>/sniper-shot.git
cd sniper-shot
python3 -m venv venv && source venv/bin/activate
pip install -r requirements.txt

cp .env.example .env
# открой .env, заполни PK + FUNDER (см. раздел «Ключи»)

python setup_keys.py            # сгенерит CLOB_API_KEY/SECRET/PASSPHRASE
python test_connection.py       # проверит, что связка работает
```

### Ключи Polymarket

1. **PK** — приватный ключ EOA, с которого Polymarket был создан. Не из UI —
   именно той wallet, которая подписывает сессию (если у тебя только proxy-
   кошелёк, см. `setup_keys.py` — он подскажет).
2. **FUNDER** — 0x-адрес твоего Polymarket proxy-wallet (это тот, что UI
   показывает как «Deposit address»).
3. Запусти `python setup_keys.py`. Скрипт подпишет API-ключ EIP-712-сообщением
   и вернёт тройку `CLOB_API_KEY` / `CLOB_SECRET` / `CLOB_PASSPHRASE`. Впиши
   их в `.env`.

### Запуск

```bash
# 1. Коллектор (Chainlink + CLOB + маркет-файндер). Один процесс.
python -m collector.main

# 2. Дашборд в отдельном окне
python -m dashboard.server
# → открой http://127.0.0.1:8050
```

Все стратегии стартуют в **paper mode** по умолчанию. Переключение
стратегии в live режим — **только с дашборда по паролю**
(`BOT_LIVE_PASSWORD`).

---

## Данные

Все runtime-артефакты пишутся в `data/` (в репозиторий не попадают):

```
data/
├── sessions/*.json                записи 5M/15M маркетов (bid/ask/last/mid)
├── latency/*.csv                  бенчи сбора
├── trades/*.json                  исполненные / paper-сделки
├── bot_state.json, bot_config.json
├── sniper_m5_state.json, sniper_m5_config.json
├── sniper_m5_predictions/*.json
└── ...
```

Бэктест идёт по `data/sessions/` — можно загрузить туда свои архивы и
запустить `bot/backtest.py`.

---

## Безопасность

- `.env` **не** коммитится (см. `.gitignore`).
- Дашборд требует пароль (`BOT_LIVE_PASSWORD`) перед любым переключением в
  live и перед выставлением реального ордера. **Поменяй дефолтный `unlockbot`**
  перед тем, как выставлять дашборд наружу.
- Байнд по умолчанию `127.0.0.1:8050`. Для публичного доступа —
  reverse-proxy (nginx) + HTTPS + basic-auth.
- Live-ордера отправляются в изолированном subprocess'е — приватный ключ
  живёт только внутри него и никогда не попадает в collector / Binance-сокет.

---

## Discovery / research заметки

Практические цифры по edge, проскальзыванию и движению лимит-книги для
5M BTC и ETH на Polymarket лежат в соседнем каталоге `../research/`
(если клонировал монорепо `Sniper Shot`): `manipulation_cost_xrp_doge.md`,
`resolution_feed_analysis.md` и пр.

---

## Лицензия

MIT — см. [LICENSE](./LICENSE).
