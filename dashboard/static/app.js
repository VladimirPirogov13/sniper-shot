// Sniper Shot Dashboard v2 — Full Russian UI

const API = '';
let _sessions = null;

// ============================================================
// ROUTER (hash-based deep-links)
// ============================================================
// URL form: #/home, #/btc/m5, #/eth/1h, #/archive/joystick-live

function parseRoute() {
    const h = (location.hash || '').replace(/^#\/?/, '');
    return h || 'home';
}

function navigateTo(route, replace=false) {
    const target = '#/' + route;
    if (location.hash === target) { applyRoute(); return; }
    if (replace) location.replace(target); else location.hash = target;
}

function applyRoute() {
    const route = parseRoute();
    let item = document.querySelector(`.nav-item[data-route="${route}"]`);
    if (!item) {
        // Unknown route → fall back to home
        navigateTo('home', true);
        return;
    }
    // Activate nav item
    document.querySelectorAll('.nav-item').forEach(t => t.classList.remove('active'));
    item.classList.add('active');

    // Open the parent group if collapsed
    const group = item.closest('.nav-group');
    if (group && group.classList.contains('collapsed')) group.classList.remove('collapsed');

    // Activate panel
    const panelId = item.dataset.panel;
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    const panel = document.getElementById(panelId);
    if (panel) panel.classList.add('active');

    loadPanel(panelId, route);
}

document.addEventListener('DOMContentLoaded', () => {
    // Nav item clicks → change hash → applyRoute (via hashchange)
    document.querySelectorAll('.nav-item').forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            const route = item.dataset.route;
            if (route) navigateTo(route);
        });
    });

    // Collapsible asset groups
    document.querySelectorAll('.nav-group').forEach(group => {
        const header = group.querySelector('.nav-group-header');
        const key = 'nav-group-' + group.dataset.group;
        if (localStorage.getItem(key) === '1') group.classList.add('collapsed');
        if (header) header.addEventListener('click', () => {
            group.classList.toggle('collapsed');
            localStorage.setItem(key, group.classList.contains('collapsed') ? '1' : '0');
        });
    });

    // Sidebar collapse toggle
    const toggle = document.getElementById('sb-toggle');
    const sidebar = document.getElementById('sidebar');
    if (toggle && sidebar) {
        if (localStorage.getItem('sb-collapsed') === '1') sidebar.classList.add('collapsed');
        toggle.addEventListener('click', () => {
            sidebar.classList.toggle('collapsed');
            localStorage.setItem('sb-collapsed', sidebar.classList.contains('collapsed') ? '1' : '0');
            toggle.textContent = sidebar.classList.contains('collapsed') ? '»' : '«';
        });
        toggle.textContent = sidebar.classList.contains('collapsed') ? '»' : '«';
    }

    // Deep-link routing
    window.addEventListener('hashchange', applyRoute);
    if (!location.hash) navigateTo('home', true); else applyRoute();
});

// Compute ROI (%) and per-trade Sharpe from trades array + capital
function calcRoiSharpe(trades, capital) {
    const settled = (trades || []).filter(t => t && t.status === 'settled' && t.pnl != null);
    if (!settled.length || !capital) return { roi: 0, sharpe: 0, n: 0 };
    const pnls = settled.map(t => t.pnl);
    const total = pnls.reduce((a, b) => a + b, 0);
    const roi = total / capital * 100;
    if (pnls.length < 2) return { roi, sharpe: 0, n: pnls.length };
    const mean = total / pnls.length;
    const variance = pnls.reduce((acc, p) => acc + (p - mean) ** 2, 0) / (pnls.length - 1);
    const std = Math.sqrt(variance);
    const sharpe = std > 0 ? mean / std : 0;
    return { roi, sharpe, n: pnls.length };
}

async function fetchJSON(url) {
    const r = await fetch(API + url);
    if (!r.ok) throw new Error(`HTTP ${r.status} on ${url}`);
    const text = await r.text();
    try { return JSON.parse(text); }
    catch(e) { throw new Error(`Not JSON from ${url}: ${text.substring(0,100)}`); }
}

// Методички для каждой вкладки — показываются внизу
const METHODOLOGY = {
    overview: `
        <h3>Методичка: Обзор</h3>
        <p><b>Что это:</b> Главная страница — общая картина по собранным данным и рекомендация по стратегии.</p>
        <p><b>Что показывает:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Сессии 15М/5М</b> — сколько окон собрано на каждом рынке. 15М окно = 15 минут, 5М = 5 минут. На Polymarket каждое окно — это отдельный рынок btc-updown с двумя токенами (Up/Down), которые разыгрывают $1 в зависимости от того, вырастет BTC за это время или упадёт.</li>
            <li><b>CLOB API задержка</b> — время ответа биржи Polymarket (мс). Влияет на минимально безопасный T-offset: чем больше задержка, тем раньше надо заходить, чтобы ордер успел исполниться.</li>
            <li><b>Лучший T-offset</b> — оптимальная глубина входа по текущим данным с наивысшим EV (ожидаемой прибылью).</li>
        </ul>
        <p><b>Как рассчитывается "Лучший T-offset":</b><br>
        Для каждой глубины T ∈ {5, 10, 15... 210}с считаем: сделки = сессии где на тике (окно-T) BTC движется в сторону Up/Down. Win Rate = % верных прогнозов. EV = WR × (1 − цена) − (1 − WR) × цена. Выбираем T с максимальным EV.</p>
        <p><b>Обновление:</b> каждые 15 секунд.</p>
    `,

    scalper: `
        <h3>Методичка: Scalper (Joystick v2)</h3>
        <p><b>Отличие от Sniper:</b> скальпинг внутри сессии — множество round-trips (купил → продал) вместо одной ставки до конца окна. Только maker-ордера ($0 комиссии).</p>

        <p><b>Два параллельных прогноза:</b></p>
        $$ P_{\\text{session}} = N\\!\\left(\\frac{\\ln(S_t/K)}{\\sigma \\sqrt{\\tau}}\\right) $$
        — вероятность финального исхода. Определяет <b>сторону</b> (Up или Down).

        $$ P_{\\text{short}} = N\\!\\left(\\frac{\\text{momentum}}{\\sigma}\\right) $$
        — краткосрочный прогноз на $\\Delta t$ секунд. Определяет <b>момент</b> входа и выхода.

        где momentum $= \\sum_{i=t-4}^{t} r_i$ — сумма последних 5 log-returns.

        <p><b>Адаптивный горизонт $\\Delta t$:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li>$\\sigma_{\\text{ann}} > 80\\%$ → $\\Delta t = 3$ с</li>
            <li>$60\\%{-}80\\%$ → 5 с</li>
            <li>$40\\%{-}60\\%$ → 8 с (нормальный BTC)</li>
            <li>$25\\%{-}40\\%$ → 12 с</li>
            <li>$<25\\%$ → 15 с</li>
        </ul>

        <p><b>Вход (entry):</b></p>
        <ol style="margin-left:20px;line-height:1.8">
            <li>$P_{\\text{session}} > 0.55$ → сторона Up (или $<0.45$ → Down)</li>
            <li>$P_{\\text{short}}$ подтверждает направление $\\geq$ p_entry (0.70)</li>
            <li>edge $= P_{\\text{session}} - \\text{token\\_mid} \\geq$ entry_edge (0.05)</li>
            <li>Maker bid @ $\\text{mid} - \\text{bid\\_offset}$ (0.01)</li>
        </ol>

        <p><b>Выход (exit) — 4 условия:</b></p>
        <ol style="margin-left:20px;line-height:1.8">
            <li><b>Take profit:</b> unrealized $\\geq$ 3% И momentum ослабевает</li>
            <li><b>Stop loss:</b> unrealized $\\leq$ −8%</li>
            <li><b>Session reversal:</b> $P_{\\text{session}}$ перевернулось (Up→Down или наоборот)</li>
            <li><b>Short reversal:</b> $P_{\\text{short}}$ противоположный И мы в плюсе</li>
        </ol>

        <p><b>Таймлайн сессии:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li>$t < $ start_after (30с) → warming up, ничего не делаем</li>
            <li>$t \\geq$ start_after И $\\tau >$ stop_before → основной цикл</li>
            <li>$\\tau <$ stop_before (5с) → закрываем всё</li>
            <li>Между трейдами — cooldown (10с)</li>
            <li>Макс. round-trips за сессию — max_trades_per_session (6)</li>
        </ul>

        <p><b>Vol-regime gate:</b> если $\\sigma_{\\text{ann}} > 200\\%$ (flash crash) или $< 5\\%$ (мёртвый рынок) — пропускаем сессию.</p>

        <p><b>P&L round-trip (paper mode):</b></p>
        $$ \\text{PnL} = \\text{qty} \\times (\\text{sell\\_price} - \\text{buy\\_price}) $$
        Maker fees = 0, поэтому весь spread — наш.
    `,

    joystick: `
        <h3>Методичка: Joystick — Real-Time Binary Option Pricer</h3>
        <p><b>Идея:</b> каждую секунду в последние N секунд окна бот считает вероятность $P(S_T > K)$ по модели Geometric Brownian Motion, используя текущую цену BTC, оставшееся время и скользящую оценку волатильности. Ставит когда $P_{\\text{model}} \\geq$ threshold И маржа достаточна.</p>

        <p><b>Базовая формула GBM:</b></p>
        $$ d_2 = \\frac{\\ln(S_t / K)}{\\sigma \\cdot \\sqrt{\\tau}}, \\quad P(S_T > K) = N(d_2) $$
        где $S_t$ — текущая цена BTC, $K$ — цена на старте окна (target), $\\sigma$ — per-second volatility, $\\tau$ — секунд до конца, $N()$ — CDF нормального распределения.

        <p><b>Оценка волатильности (EWMA, $\\lambda=0.94$):</b></p>
        $$ r_t = \\ln(S_t / S_{t-1}) $$
        $$ \\sigma^2_t = \\lambda \\cdot \\sigma^2_{t-1} + (1 - \\lambda) \\cdot r_t^2 $$
        Effective window: $1 / (1 - \\lambda) \\approx 16$ наблюдений. Оптимально для 5-30 сек прогноза.

        <p><b>Поправка на Order Book Imbalance (опционально):</b></p>
        $$ P_{\\text{adj}} = \\sigma(\\text{logit}(P_{\\text{base}}) + w \\cdot \\text{OBI}) $$
        По умолчанию $w=0$ (OBI feed пока не подключён).

        <p><b>Условие входа:</b></p>
        <ol style="margin-left:20px;line-height:1.8">
            <li>$\\tau \\leq$ sniper_window (обычно 30с)</li>
            <li>EWMA имеет $\\geq 60$ наблюдений ($\\sigma$ определён)</li>
            <li>$|S_t - K| \\geq$ min_delta_usd (типично $5)</li>
            <li>$P_{\\text{model}} \\geq$ p_threshold (типично 0.90)</li>
            <li>Маржа $(1 - \\text{cost}) / \\text{cost} \\geq$ min_margin</li>
        </ol>

        <p><b>Сторона ставки:</b></p>
        $$ \\text{side} = \\begin{cases} \\text{UP}, & P_{\\text{up}} \\geq \\text{threshold} \\\\ \\text{DOWN}, & (1 - P_{\\text{up}}) \\geq \\text{threshold} \\end{cases} $$

        <p><b>Kelly sizing:</b></p>
        $$ b = \\frac{1 - \\text{cost}}{\\text{cost}}, \\quad f^* = \\frac{P \\cdot b - (1 - P)}{b} $$
        Half-Kelly = $f^* / 2$, cap 50% от капитала.

        <p><b>Параметры UI:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>P threshold</b> — минимальная вероятность для входа (0.80–0.97)</li>
            <li><b>Min margin</b> — минимальная маржа после fees (0.01–0.10)</li>
            <li><b>Window</b> — сколько секунд до конца окна начинаем мониторинг</li>
            <li><b>λ EWMA</b> — decay factor, 0.94 стандарт (RiskMetrics)</li>
            <li><b>OBI weight</b> — вес ордербука в модели (0 = отключён)</li>
            <li><b>Min Δ, $</b> — минимальное абс. отклонение BTC от target (защита от шума)</li>
        </ul>

        <p><b>Отличие от Sniper Bot:</b> Sniper ставит при статических условиях (фиксированный T-offset + движение). Joystick ставит когда **модель уверена** — может войти раньше если d₂ большой, или дождаться конца окна если движение слабое.</p>
    `,

    bot: `
        <h3>Методичка: Торговый бот</h3>
        <p><b>Что это:</b> Автоматический бот, торгующий 5М BTC Up/Down рынки на Polymarket по Sniper-стратегии.</p>

        <p><b>Архитектура:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Бэкграунд-процесс</b> внутри коллектора — проверяет рынок каждую секунду</li>
            <li><b>Условие входа:</b> за T-offset секунд до конца окна если (|BTC дельта| > min_delta) И (цена токена ≤ max_price) И (маржа ≥ min_margin)</li>
            <li><b>Сторона:</b> прогноз совпадает со знаком дельты (UP если BTC вырос, DOWN если упал)</li>
            <li><b>Исполнение:</b> paper — фиктивная запись; live — реальный CLOB ордер через SS Ireland</li>
            <li><b>Settlement:</b> через 5 сек после конца окна читаем исход из session-файла, считаем P&L</li>
        </ul>

        <p><b>Режимы:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>PAPER</b> (жёлтый) — симуляция без реальных ордеров. Безопасно для теста.</li>
            <li><b>LIVE</b> (красный) — реальные деньги. Требует пароль подтверждения. Только через VPN Ireland.</li>
        </ul>

        <p><b>Параметры:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Рынок</b> — 5М (default, больше сделок) или 15М</li>
            <li><b>T-offset, с</b> — за сколько секунд до конца заходить</li>
            <li><b>Макс. цена, $</b> — не входить если токен дороже (контроль маржи)</li>
            <li><b>Мин. маржа, %</b> — дополнительный фильтр = (1 − цена) × 100</li>
            <li><b>Мин. дельта, %</b> — порог движения BTC для входа</li>
            <li><b>Ордер</b> — Maker (лимит, 0% fee) или Taker (рынок, ~1.8%)</li>
            <li><b>Размер позиции:</b> Фикс / Half-Kelly / Quarter-Kelly</li>
            <li><b>Капитал</b> — стартовый банк для Kelly-компаундинга</li>
        </ul>

        <p><b>Защита:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Макс. убыток/день</b> — стоп при достижении</li>
            <li><b>Макс. сделок/день</b> — предохранитель от флаппинга</li>
            <li><b>1 сделка на сессию</b> — не входит повторно в то же окно</li>
            <li><b>VPN для ордеров</b> — live-ордера через SOCKS5 Ireland (geo-compliance)</li>
        </ul>

        <p><b>Формула P&L сделки:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li>fee = 0 (maker) или 0.072 × p × (1−p) (taker)</li>
            <li>Выигрыш: pnl = shares × (1.0 − price − fee)</li>
            <li>Проигрыш: pnl = −shares × (price + fee)</li>
        </ul>

        <p><b>Статусы бота:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li>● АКТИВЕН (зелёный) — работает, отправляет ордера</li>
            <li>○ ВЫКЛЮЧЕН (серый) — мониторит, но не торгует</li>
            <li>● НЕ ОТВЕЧАЕТ (красный) — heartbeat >5с, проблема с коллектором</li>
        </ul>

        <p><b>Обновление UI:</b> каждую секунду.</p>
    `,

    live: `
        <h3>Методичка: Live</h3>
        <p><b>Что это:</b> Мониторинг текущих активных сессий 15М и 5М в реальном времени.</p>
        <p><b>Что показывает:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>BTC</b> — текущая цена BTC из Chainlink oracle (обновляется каждую секунду). Стрелка = тренд за последние 10 тиков.</li>
            <li><b>Дельта</b> — изменение BTC от цены открытия окна (%). Зелёный >+0.02%, красный <−0.02%.</li>
            <li><b>Лидер</b> — сторона с более высокой ценой токена (UP или DOWN). Цена токена ≈ вероятность исхода.</li>
            <li><b>UP/DOWN mid</b> — midpoint цены на CLOB (середина между bid и ask). Маржа = 1.00 − цена (сколько заработаем если выиграем).</li>
            <li><b>График</b>: красная/зелёная линия — BTC (левая ось, $), зелёная тонкая — цена Up-токена (правая ось, 0-1).</li>
            <li><b>Таймер</b> — осталось до конца окна. При 00:00 окно закроется и цена BTC в этот момент определит исход.</li>
        </ul>
        <p><b>Как работает сбор:</b> Коллектор подписан на Chainlink WebSocket для BTC, опрашивает CLOB REST API каждую секунду для цен токенов, находит активные окна через Gamma API, записывает тик в JSON.</p>
        <p><b>Обновление:</b> каждые 2 секунды.</p>
    `,

    sniper: `
        <h3>Методичка: Sniper-анализ</h3>
        <p><b>Суть стратегии:</b> покупаем победный токен за $T$ секунд до конца окна. Чем позже вход — тем выше точность, но ниже маржа.</p>

        <p><b>Прогноз стороны на тике $t$:</b></p>
        $$ \\text{side}(t) = \\begin{cases} \\text{UP}, & \\text{если } \\Delta_{BTC}(t) > 0 \\\\ \\text{DOWN}, & \\text{если } \\Delta_{BTC}(t) < 0 \\end{cases} $$

        <p><b>Win Rate:</b></p>
        $$ WR = \\frac{\\text{верных прогнозов}}{\\text{всего прогнозов}} $$

        <p><b>Маржа (запас прибыли):</b></p>
        $$ M = (1 - \\bar{p}) \\times 100\\% $$
        где $\\bar{p}$ — средняя цена входа в токен.

        <p><b>Комиссия Taker (Polymarket):</b></p>
        $$ \\text{fee}(p) = 0.072 \\cdot p \\cdot (1 - p) $$

        <p><b>Ожидаемая прибыль на шер:</b></p>
        $$ EV_{\\text{maker}} = WR \\cdot (1 - p) - (1 - WR) \\cdot p $$
        $$ EV_{\\text{taker}} = WR \\cdot (1 - p - \\text{fee}) - (1 - WR) \\cdot (p + \\text{fee}) $$

        <p><b>Score оптимума:</b></p>
        $$ \\text{Score} = M \\cdot WR $$

        <p><b>Как читать графики:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Поиск оптимума:</b> синяя линия = точность (правая ось), жёлтая = маржа, зелёные/красные столбцы = EV. Вертикаль = оптимум.</li>
            <li><b>Score бары:</b> выше = лучше. Зелёные — прибыльные, серые — нет.</li>
            <li><b>Вероятность удержания:</b> тепловая карта P(тренд сохранится до конца) по checkpoint x дельта. Зелёный ≥90%.</li>
            <li><b>Рекомендация по раннему входу:</b> для каждой дельты — earliest checkpoint где P≥95%. Позволяет заходить раньше T-offset если движение сильное.</li>
        </ul>

        <p><b>Формула вероятности удержания:</b></p>
        $$ P_{\\text{hold}}(b, cp) = \\frac{\\#\\{\\text{sessions где } |\\Delta_{cp}| \\in b \\text{ и } \\text{sign}(\\Delta_{cp}) = \\text{outcome}\\}}{\\#\\{\\text{sessions где } |\\Delta_{cp}| \\in b\\}} $$
        где $b$ — bucket по |дельте BTC|, $cp$ — checkpoint как % окна (от 30% до 98%).

        <p><b>Практическое применение:</b> Если $P_{\\text{hold}} \\geq 0.95$ при checkpoint 80% окна и дельте >0.2%, тренд почти наверняка сохранится. Можно входить в 80% без ожидания до конца → выше маржа, меньше риск реверса.</p>
    `,

    dryrun: `
        <h3>Методичка: Бэктест</h3>
        <p><b>Что это:</b> Симуляция торговли на исторических данных. "Что было бы если бы я торговал с такими параметрами".</p>
        <p><b>Параметры:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Макс.цена токена</b> — фильтр входа. Если токен стоит ≤ указанной цены — входим, иначе пропускаем. $0.95 = гарантия маржи ≥5%. Ключевой фильтр рентабельности.</li>
            <li><b>Ордер</b>: Taker (рыночный, комиссия ~1.8%) vs Maker (лимитный, 0% комиссии, но может не исполниться).</li>
            <li><b>Рынок</b>: все / только 15М / только 5М.</li>
            <li><b>Капитал</b>: стартовый банк $.</li>
            <li><b>Позиция</b>: Фикс = 5 шеров на сделку / Kelly, Half-Kelly, Quarter-Kelly — доля банка по критерию Келли.</li>
        </ul>
        <p><b>Критерий Келли:</b> f* = (WR × b − (1 − WR)) / b, где b = avg_win / avg_loss. Half-Kelly = f*/2 — безопаснее, меньше просадка.</p>
        <p><b>Формула симуляции:</b><br>
        Для каждой сделки: betSize = bank × kelly_frac / цена; pnl = betSize × (1−цена−fee) если win, иначе −betSize × (цена+fee). Банк компаундируется.</p>
        <p><b>Метрики в результате:</b> Винрейт, итоговый P&L, Profit Factor = общий выигрыш / общий проигрыш, Max Drawdown — максимальный откат от пика, ROI = (финал − старт) / старт × 100%.</p>
    `,

    compare: `
        <h3>Методичка: 15М vs 5М</h3>
        <p><b>Что это:</b> Сравнение двух типов рынков на Polymarket — 15-минутные и 5-минутные BTC Up/Down окна.</p>
        <p><b>Ключевые различия:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Частота:</b> 15М = 96 окон/день, 5М = 288 окон/день. Больше сделок = больше возможностей.</li>
            <li><b>Предсказуемость:</b> за 15 мин BTC может сформировать тренд, за 5 мин — больше шума.</li>
            <li><b>Ликвидность:</b> 15М обычно имеет лучшую ликвидность, 5М — хуже спреды.</li>
            <li><b>% реверсов</b> — % сессий где BTC развернулся после середины окна. Высокий % = сложно предсказать.</li>
        </ul>
        <p><b>Как принять решение:</b> Сравните EV Maker на лучших T-offset для каждого. Если 5М даёт сопоставимый или больший EV — 5М выгоднее из-за частоты. Если 15М сильно лучше по стабильности (низкие реверсы, выше WR) — стабильность важнее.</p>
        <p><b>Вердикт вверху</b> автоматически отвечает на вопрос "стоит ли лезть на 5М" на основе текущих данных.</p>
    `,

    latency: `
        <h3>Методичка: Задержка</h3>
        <p><b>Что это:</b> Замер времени отклика основных API Polymarket. Критично для T-offset — если API медленный, ранний вход невозможен.</p>
        <p><b>Компоненты:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>CLOB API (RTT)</b> — основной API для ордеров. Норма: <200мс.</li>
            <li><b>Polygon RPC</b> — блокчейн Polygon для подтверждения транзакций. 200-500мс.</li>
            <li><b>Gamma API</b> — каталог рынков. 100-300мс.</li>
            <li><b>Минимальный безопасный T-offset</b> — рассчитан из CLOB RTT: чем больше задержка, тем позже приходится заходить, чтобы ордер гарантированно успел.</li>
        </ul>
        <p><b>Формула безопасного T-offset:</b><br>
        Safe T = max(10, ceil(RTT_max × 3 / 1000)) секунд. Множитель 3 = запас на retry и on-chain confirmation.</p>
    `,

    strategies: `
        <h3>Методичка: Движок стратегий</h3>
        <p><b>Что это:</b> автоматический перебор всех конфигураций и ранжирование по суточному приросту банка.</p>

        <p><b>Перебираемые параметры:</b> T-offset (13 значений) × Макс.цена (8) × Тип ордера (2) × Рынок (3) = до 768 комбинаций.</p>

        <p><b>Попадание и частота сделок:</b></p>
        $$ \\text{hit rate} = \\frac{N_{\\text{trades}}}{N_{\\text{sessions}}} \\quad\\quad \\text{trades/day} = \\text{hit rate} \\times W_{\\text{day}} $$
        где $W_{\\text{day}}$: 15М = 96, 5М = 288, все = 384.

        <p><b>Bayesian-скорректированный WR</b> (для борьбы с overfit):</p>
        $$ WR_{\\text{adj}} = \\frac{\\text{wins}}{n + 1} $$
        Добавляется 1 виртуальный проигрыш — при 100% WR на малой выборке Kelly иначе ломается.

        <p><b>Критерий Келли:</b></p>
        $$ f^* = \\frac{WR \\cdot b - (1 - WR)}{b}, \\quad b = \\frac{\\bar{w}}{\\bar{l}}, \\quad f^* \\in [0, 0.25] $$
        где $b$ — отношение среднего выигрыша к среднему проигрышу. Cap 25% — защита от переторговки.

        <p><b>Half-Kelly компаундинг:</b></p>
        $$ hk = \\frac{f^*}{2} $$
        $$ \\mu_{\\text{win}} = 1 + hk \\cdot \\frac{1 - p}{p}, \\quad \\mu_{\\text{loss}} = 1 - hk $$

        <p><b>Ожидаемый лог-рост на сделку:</b></p>
        $$ \\mathbb{E}[\\ln g] = WR \\cdot \\ln(\\mu_{\\text{win}}) + (1 - WR) \\cdot \\ln(\\mu_{\\text{loss}}) $$

        <p><b>Суточный прирост банка:</b></p>
        $$ G_{\\text{day}} = \\exp\\left(\\text{trades/day} \\cdot \\mathbb{E}[\\ln g]\\right) - 1, \\quad G_{\\text{day}} \\leq 200\\% $$

        <p><b>Штраф за малую выборку (confidence):</b></p>
        $$ C = \\max\\left(0, 1 - \\frac{3}{\\sqrt{n}}\\right) $$

        <p><b>Итоговый рейтинг:</b></p>
        $$ G_{\\text{adj}} = G_{\\text{day}} \\cdot C $$

        <p><b>Sharpe на сделку:</b></p>
        $$ \\text{Sharpe} = \\frac{\\mathbb{E}[\\text{PnL}]}{\\sigma(\\text{PnL})} $$
        Нормы: $<0$ убыточно, $0.05{-}0.15$ приемлемо, $0.15{-}0.30$ хорошо, $>0.30$ отлично.

        <p><b>Обновление:</b> автоматически каждый час.</p>
    `,

    fees: `
        <h3>Методичка: Калькулятор комиссий</h3>
        <p><b>Polymarket fee model (бинарные рынки):</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Taker fee = 0.072 × p × (1 − p)</b>, где p — цена токена (0..1). Максимум fee при p=0.5 (1.8%).</li>
            <li><b>Maker fee = 0</b>. Но ваш ордер должен быть сначала исполнен контрагентом.</li>
        </ul>
        <p><b>Формулы:</b></p>
        <ul style="margin-left:20px;line-height:1.8">
            <li><b>Итого Taker = шеров × цена + fee_taker × шеров</b></li>
            <li><b>Итого Maker = шеров × цена</b></li>
            <li><b>Breakeven Taker WR = (цена + fee) / 1.0</b> — минимальный винрейт для безубытка</li>
            <li><b>Breakeven Maker WR = цена</b> — минимальный WR без комиссии</li>
            <li><b>EV @ X% WR = X × (1 − цена − fee) − (1 − X) × (цена + fee)</b></li>
        </ul>
        <p><b>Эффективная ставка fee (% от инвестиции): 0.072 × (1 − p) × 100%</b>. При p=0.9 → 0.72%, при p=0.5 → 3.6%.</p>
    `,
};

function methodologyCard(key) {
    const content = METHODOLOGY[key] || '';
    return `<details class="card methodology-details" ontoggle="if(this.open && window.MathJax && window.MathJax.typesetPromise) window.MathJax.typesetPromise([this])" style="margin-top:16px;background:#0f0f17;border-color:#2a2a3a">
        <summary style="cursor:pointer;font-size:12px;color:#4fc3f7;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;list-style:none;display:flex;align-items:center;gap:8px">
            <span class="meth-arrow">▶</span> Методичка
        </summary>
        <div style="font-size:12px;color:#888;line-height:1.6;padding-top:12px">${content}</div>
    </details>`;
}

async function getAllSessions() {
    if (!_sessions) _sessions = await fetchJSON('/api/sessions');
    return _sessions;
}

function fmtTime(ts) {
    return new Date(ts * 1000).toLocaleTimeString('ru-RU', {hour:'2-digit', minute:'2-digit'});
}

let panelRefreshTimer = null;

async function loadPanel(id, route) {
    _sessions = null; // refresh
    if (panelRefreshTimer) { clearInterval(panelRefreshTimer); panelRefreshTimer = null; }

    const map = {
        'panel-home':            loadHome,
        'panel-joystick-live':   loadJoystickLive,
        'panel-scalper-live':    loadScalperLive,   // = BTC / M5
        'panel-eth-m5':          loadScalperLiveEth, // = ETH / M5
        'panel-scalper-15m':     loadScalper15m,    // = BTC / M15
        'panel-prophet-btc-m5':  () => {
            const el = document.getElementById('panel-prophet-btc-m5');
            if (el && typeof window.loadProphetBtcM5 === 'function') {
                window.loadProphetBtcM5(el);
            }
        },
        'panel-sniper-btc-m5':  () => {
            const el = document.getElementById('panel-sniper-btc-m5');
            if (el && typeof window.loadSniperBtcM5 === 'function') {
                window.loadSniperBtcM5(el);
            }
        },
        'panel-edu':             loadEducation,
    };
    if (map[id]) {
        map[id]();
    } else if (/^panel-(btc|eth|sol|xrp)-(m5|m15|1h|4h)$/.test(id)) {
        renderPlaceholder(id, route || '');
    }

    // Auto-refresh panels
    const refreshIntervals = {
        'panel-home': 10000,
    };
    if (refreshIntervals[id]) {
        panelRefreshTimer = setInterval(() => {
            if (document.querySelector(`#${id}.active`) && map[id]) {
                _sessions = null;
                map[id]();
            } else {
                clearInterval(panelRefreshTimer);
                panelRefreshTimer = null;
            }
        }, refreshIntervals[id]);
    }
}

// ============================================================
// HOME — navigation hub + market status tiles
// ============================================================
// Only live bots are listed here. WIP tiles are removed — empty slots were
// noisy on the home page. Each section groups related bots with a short
// description so a new user understands the role at a glance.
const HOME_SECTIONS = [
    {
        id: 'scalpers',
        title: 'Скальперы',
        desc: 'Быстрые maker-стратегии внутри одного окна: вход на край стакана, фиксация по TP/SL или на резолве.',
        tiles: [
            { asset:'BTC', color:'#c96442', tf:'M5',  route:'btc/m5',  impl:'scalper-live',
              desc:'BTC Up/Down 5 мин, maker-скальпинг на краю стакана.' },
            { asset:'BTC', color:'#c96442', tf:'M15', route:'btc/m15', impl:'scalper-15m',
              desc:'BTC Up/Down 15 мин, более медленный режим и больший edge.' },
            { asset:'ETH', color:'#8b8d96', tf:'M5',  route:'eth/m5',  impl:'scalper-live-eth',
              desc:'ETH Up/Down 5 мин, независимый фид цены и свой конфиг.' },
        ],
    },
    {
        id: 'prophet',
        title: 'Пророк',
        desc: 'Прогноз P(Up) по модели GBM + 5 микро-факторов (CVD, funding, basis, дисбаланс, глубина), вход по edge к рыночной котировке.',
        tiles: [
            { asset:'BTC', color:'#c96442', tf:'M5', route:'prophet/btc/m5', impl:'prophet-btc-m5',
              desc:'BTC M5 предсказание + торговля, EWMA-сглаживание, гейт min_target_delta.' },
        ],
    },
    {
        id: 'sniper',
        title: 'Снайпер',
        desc: 'Одиночный «выстрел» в последние τ∈[10..35] секунд окна: волатильность-нормированный z-score, одна сделка на сессию.',
        tiles: [
            { asset:'BTC', color:'#c96442', tf:'M5', route:'sniper/btc/m5', impl:'sniper-btc-m5',
              desc:'Late-window снайпер: EWMA-σ, Φ(z), честный paper-слиппедж.' },
        ],
    },
        ],
    },
];

async function loadHome() {
    const el = document.getElementById('panel-home');
    if (!el.dataset.built) {
        el.innerHTML = _buildHomeSkeleton();
        el.dataset.built = '1';
        el.querySelectorAll('.market-card[data-route]').forEach(card => {
            card.addEventListener('click', () => {
                if (card.classList.contains('wip')) return;
                navigateTo(card.dataset.route);
            });
        });
        // Enable/disable switch
        el.querySelectorAll('input[data-enabled]').forEach(inp => {
            inp.addEventListener('change', async (e) => {
                e.stopPropagation();
                const impl = inp.dataset.impl;
                const path = impl === 'scalper-15m'      ? '/api/scalper_15m/toggle'
                          : impl === 'scalper-live'     ? '/api/scalper_live/toggle'
                          : impl === 'scalper-live-eth' ? '/api/scalper_live_eth/toggle'
                          : null;
                if (!path) return;
                inp.disabled = true;
                try { await fetch(path, {method:'POST'}); }
                catch(err) { console.warn('toggle failed', err); }
                setTimeout(() => { inp.disabled = false; _refreshHome(); }, 400);
            });
        });
        // Paper ↔ Live switch
        el.querySelectorAll('input[data-mode]').forEach(inp => {
            inp.addEventListener('change', async (e) => {
                e.stopPropagation();
                const impl = inp.dataset.impl;
                const goingLive = inp.checked;
                inp.disabled = true;
                try {
                    if (goingLive) {
                        if (!confirm('⚠ Переключить в LIVE (реальные ордера на Polymarket)?')) {
                            inp.checked = false; inp.disabled = false; return;
                        }
                        const url = impl === 'scalper-15m'      ? '/api/scalper_15m/live'
                                  : impl === 'scalper-live-eth' ? '/api/scalper_live_eth/live'
                                  :                                '/api/scalper_live/live';
                        const r = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({})});
                        const d = await r.json().catch(() => ({}));
                        if (!d.ok) { alert('Ошибка: ' + (d.error||'не удалось переключить')); inp.checked = false; }
                    } else {
                        if (!confirm('Вернуться в PAPER режим?')) { inp.checked = true; inp.disabled = false; return; }
                        const url = impl === 'scalper-15m'      ? '/api/scalper_15m/paper'
                                  : impl === 'scalper-live-eth' ? '/api/scalper_live_eth/paper'
                                  :                                '/api/scalper_live/paper';
                        await fetch(url, {method:'POST'});
                    }
                } catch(err) { console.warn('mode toggle failed', err); inp.checked = !goingLive; }
                setTimeout(() => { inp.disabled = false; _refreshHome(); }, 400);
            });
        });
    }
    await _refreshHome();
}

function _buildHomeSkeleton() {
    const CTRL_IMPLS = new Set(['scalper-live', 'scalper-15m', 'scalper-live-eth']);

    function renderTile(t) {
        const soon = !!t.soon;
        const hasCtrl = !soon && CTRL_IMPLS.has(t.impl);
        const ctrlsTop = hasCtrl ? `
            <div class="mc-ctrls-top" onclick="event.stopPropagation()">
                <label class="mc-ctrl" title="Вкл / выкл">
                    <span class="ctrl-lbl">Бот</span>
                    <label class="switch">
                        <input type="checkbox" data-enabled data-impl="${t.impl}" data-route="${t.route}">
                        <span class="slider"></span>
                    </label>
                    <span class="ctrl-state off" data-enabled-state>off</span>
                </label>
                <label class="mc-ctrl" title="PAPER ↔ LIVE">
                    <span class="ctrl-lbl">Режим</span>
                    <label class="switch live">
                        <input type="checkbox" data-mode data-impl="${t.impl}" data-route="${t.route}">
                        <span class="slider"></span>
                    </label>
                    <span class="ctrl-state paper" data-mode-state>paper</span>
                </label>
            </div>` : '';

        const kv = hasCtrl ? `
            <div class="mc-kv">
                <span class="k">PnL</span><span class="v" data-pnl>—</span>
                <span class="k">Сделок</span><span class="v" data-trades>—</span>
                <span class="k">WR</span><span class="v" data-wr>—</span>
                <span class="k">В работе</span><span class="v" data-eq>—</span>
            </div>` : (soon
                ? `<div class="mc-note">В разработке — скоро</div>`
                : `<div class="mc-note">Открыть панель бота →</div>`);

        const status = soon
            ? '<span class="mc-status wip" data-status>soon</span>'
            : '<span class="mc-status off" data-status>—</span>';

        return `
            <div class="market-card ${soon?'wip':''}" data-route="${t.route}" data-impl="${t.impl||''}">
                ${ctrlsTop}
                <div class="mc-head">
                    <span class="mc-asset" style="color:${t.color}">${t.asset}</span>
                    <span class="mc-tf">${t.tf}</span>
                    ${status}
                </div>
                ${t.desc ? `<div class="mc-desc">${t.desc}</div>` : ''}
                ${kv}
            </div>`;
    }

    const sections = HOME_SECTIONS.map(sec => `
        <section class="home-section" data-section="${sec.id}">
            <div class="home-section-head">
                <h2 class="home-section-title">${sec.title}</h2>
                <div class="home-section-desc">${sec.desc}</div>
            </div>
            <div class="home-grid">${sec.tiles.map(renderTile).join('')}</div>
        </section>
    `).join('');

    return `
      <div class="home-wrap">
        <div class="home-hero">
            <div>
                <div class="home-title">Sniper <span class="accent">Shot</span></div>
                <div class="home-sub">Торговля бинарными опционами на Polymarket: скальперы, прогностические модели и копирование инсайдерских ставок.</div>
                <div class="home-net">
                    <div class="net-pill" id="net-vpn"><span class="dot"></span><span class="lbl">VPN</span><span class="rtt">—</span></div>
                    <div class="net-pill" id="net-poly"><span class="dot"></span><span class="lbl">Polymarket</span><span class="rtt">—</span></div>
                </div>
            </div>
            <div class="home-global">
                <div class="stat"><span class="lbl">Активных ботов</span><span class="val" id="home-active-bots">—</span></div>
                <div class="stat"><span class="lbl">PnL сегодня</span><span class="val" id="home-pnl-today">—</span></div>
                <div class="stat"><span class="lbl">USDC real</span><span class="val" id="home-usdc">—</span></div>
                <div class="stat"><span class="lbl">Equity USDC</span><span class="val" id="home-equity">—</span></div>
            </div>
        </div>
        ${sections}
      </div>
    `;
}

function _fmtUsd(v, withSign=false) {
    if (v == null || isNaN(v)) return '—';
    const s = (withSign && v>0?'+':'') + '$' + Math.abs(v).toFixed(2);
    return v<0 ? '−$'+Math.abs(v).toFixed(2) : s;
}

async function _refreshHome() {
    // Pull statuses + summary in parallel
    let s15 = null, s5 = null, s5eth = null, net = null, summary = null;
    try { s15   = await fetchJSON('/api/scalper_15m/state');      } catch(e){}
    try { s5    = await fetchJSON('/api/scalper_live/state');     } catch(e){}
    try { s5eth = await fetchJSON('/api/scalper_live_eth/state'); } catch(e){}
    try { net   = await fetchJSON('/api/network/status');         } catch(e){}
    try { summary = await fetchJSON('/api/home/summary');         } catch(e){}

    // Network pills
    function paintNet(id, info) {
        const pill = document.getElementById(id);
        if (!pill || !info) return;
        const rtt = info.latency_ms;
        const ok = !!info.reachable;
        let cls;
        if (!ok) cls = 'down';
        else if (rtt == null) cls = 'up';
        else if (rtt > 800) cls = 'slow';
        else cls = 'up';
        pill.className = 'net-pill ' + cls;
        pill.querySelector('.rtt').textContent = ok
            ? (rtt != null ? Math.round(rtt) + ' ms' : 'ok')
            : 'offline';
    }
    if (net) {
        paintNet('net-vpn',  net.vpn);
        paintNet('net-poly', net.polymarket);
    }

    let activeBots = 0;
    const portfolio = summary?.portfolio || {};
    const equityUsdc = portfolio.total;            // USDC + positions value (Polymarket)
    const usdcReal   = portfolio.usdc_balance;     // On-chain USDC
    const botMetrics = summary?.bots || {};
    const totals     = summary?.totals || {};

    function updateTile(route, state) {
        const card = document.querySelector(`.market-card[data-route="${route}"]`);
        if (!card) return;
        // /api/scalper*/state returns {state, config, recent_trades}.
        // The `enabled` flag lives on config; running-ness is reflected in state.
        const cfg = (state && state.config) || {};
        const bst = (state && state.state)  || {};
        const running = !!(cfg.enabled || bst.running || bst.enabled);
        const isLive = (cfg.paper_mode === false) || (bst.paper_mode === false);
        if (running) activeBots++;

        // Status badge
        const st = card.querySelector('[data-status]');
        if (st) {
            st.className = 'mc-status ' + (running?'live':'off');
            st.textContent = running ? 'live' : 'off';
        }

        // Metrics — from Polymarket-backed summary (real trades only today)
        const m = botMetrics[route] || {};
        const pnl = m.pnl_today;
        const trades = m.trades_today;
        const wr = m.winrate;

        const pnlEl = card.querySelector('[data-pnl]');
        if (pnlEl) {
            pnlEl.textContent = pnl != null ? _fmtUsd(pnl, true) : '—';
            pnlEl.classList.toggle('pos', pnl > 0);
            pnlEl.classList.toggle('neg', pnl < 0);
        }
        const trEl = card.querySelector('[data-trades]');
        if (trEl) {
            // Active (pending or held) = 1 if the bot currently holds a side, else 0.
            // Show in parentheses next to today's count, e.g. "12 (1)".
            const active = bst.position_side ? 1 : 0;
            const base = (trades != null) ? String(trades) : '—';
            trEl.textContent = active > 0 ? `${base} (${active})` : base;
            trEl.classList.toggle('pos', active > 0);
        }
        const wrEl = card.querySelector('[data-wr]');
        if (wrEl) wrEl.textContent = (wr != null) ? (wr + '%') : '—';
        // Capital currently at work for THIS bot: qty × entry_price of the
        // open position (0 if flat). Not to be confused with total Polymarket
        // equity which is the same number for every bot.
        const eqEl = card.querySelector('[data-eq]');
        if (eqEl) {
            const qty   = Number(bst.position_qty) || 0;
            const entry = Number(bst.position_entry_price) || 0;
            const inPlay = qty > 0 && entry > 0 ? qty * entry : 0;
            eqEl.textContent = running ? _fmtUsd(inPlay) : _fmtUsd(0);
            eqEl.classList.toggle('pos', inPlay > 0);
        }

        // Switches
        const enInp = card.querySelector('input[data-enabled]');
        const enSt  = card.querySelector('[data-enabled-state]');
        if (enInp && !enInp.disabled) enInp.checked = !!running;
        if (enSt)  { enSt.textContent = running?'on':'off'; enSt.className = 'ctrl-state ' + (running?'on':'off'); }

        const mdInp = card.querySelector('input[data-mode]');
        const mdSt  = card.querySelector('[data-mode-state]');
        if (mdInp && !mdInp.disabled) mdInp.checked = !!isLive;
        if (mdSt)  { mdSt.textContent = isLive?'live':'paper'; mdSt.className = 'ctrl-state ' + (isLive?'live':'paper'); }
    }

    updateTile('btc/m5',  s5);
    updateTile('btc/m15', s15);
    updateTile('eth/m5',  s5eth);

    // Hero stats (all 4)
    const ab = document.getElementById('home-active-bots');
    const pt = document.getElementById('home-pnl-today');
    const ur = document.getElementById('home-usdc');
    const eq = document.getElementById('home-equity');
    if (ab) ab.textContent = activeBots;
    if (pt) {
        const tp = totals.pnl_today;
        pt.textContent = (tp != null) ? _fmtUsd(tp, true) : '—';
        pt.style.color = (tp>0) ? 'var(--up)' : (tp<0) ? 'var(--down)' : 'var(--fg)';
    }
    if (ur) ur.textContent = (usdcReal   != null) ? _fmtUsd(usdcReal)   : '—';
    if (eq) eq.textContent = (equityUsdc != null) ? _fmtUsd(equityUsdc) : '—';

    // Mirror tiny live/off badges in the sidebar. We pass the same scalper
    // payloads we already fetched, so there's no extra round-trip here.
    // Prophet / Sniper live in their own independent state APIs and are handled
    // by _refreshSidebarBadges(), which runs on a timer regardless of which
    // panel is active (so statuses don't freeze on non-home pages).
    sidebarBadgeFromState('btc/m5',  s5);
    sidebarBadgeFromState('btc/m15', s15);
    sidebarBadgeFromState('eth/m5',  s5eth);
}

// ---- Sidebar badge refresh (independent of panel-home) ----
function _isRunningState(state) {
    // "Running" in the UI = user enabled the bot via its config toggle.
    // `state.state.running` is just loop-aliveness and is always true for
    // Prophet/Sniper even when disabled, so we don't use it here.
    if (!state) return false;
    const cfg = state.config || {};
    const bst = state.state  || {};
    if (cfg.enabled != null) return !!cfg.enabled;
    if (bst.enabled != null) return !!bst.enabled;
    return false;
}
function sidebarBadgeFromState(route, state) {
    const running = _isRunningState(state);
    // Use querySelectorAll — multiple bots may share the same data-market-status key
    // if we ever re-add cross-references, and we want all badges in sync.
    document.querySelectorAll(`[data-market-status="${route}"]`).forEach(b => {
        b.className = 'nav-badge ' + (running ? 'live' : 'off');
        b.textContent = running ? 'live' : 'off';
    });
}
async function _refreshSidebarBadges() {
    // Fetch each bot's state independently; ignore failures so one down API
    // doesn't poison the rest.
    const fetches = [
        ['btc/m5',          '/api/scalper_live/state'],
        ['btc/m15',         '/api/scalper_15m/state'],
        ['eth/m5',          '/api/scalper_live_eth/state'],
        ['prophet/btc/m5',  '/api/prophet/btc/m5/state'],
        ['sniper/btc/m5',   '/api/sniper/btc/m5/state'],
    ];
    await Promise.all(fetches.map(async ([route, url]) => {
        try {
            const s = await fetchJSON(url);
            sidebarBadgeFromState(route, s);
        } catch (e) { /* leave badge untouched */ }
    }));
}
// Kick off once the DOM is ready, then poll every 5 s forever.
(function _startSidebarBadgePolling() {
    const boot = () => {
        _refreshSidebarBadges();
        setInterval(_refreshSidebarBadges, 5000);
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();

// ============================================================
// PLACEHOLDER (under reconstruction) — stylish minimalist cat
// ============================================================
function renderPlaceholder(panelId, route) {
    const el = document.getElementById(panelId);
    if (!el || el.dataset.built) return;
    const parts = (route || panelId.replace(/^panel-/,'').replace(/-/,'/')).split('/');
    const asset = (parts[0]||'').toUpperCase();
    const tf = (parts[1]||'').toUpperCase();

    // Minimal sleeping cat (Claude-like line art, single stroke feel)
    const catSvg = `
      <svg class="wip-cat" viewBox="0 0 200 120" width="200" height="120" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        <!-- curled body -->
        <path d="M30 88 C 28 62, 56 48, 88 52 C 120 56, 150 58, 168 74 C 180 86, 178 96, 160 98 L 44 98 C 32 98, 30 94, 30 88 Z"/>
        <!-- ear L --> <path d="M58 54 L 62 44 L 70 52"/>
        <!-- ear R --> <path d="M82 52 L 90 42 L 94 54"/>
        <!-- closed eye -->
        <path d="M72 64 q 3 -2 6 0"/>
        <!-- nose + smile -->
        <path d="M80 70 l 2 2 l 2 -2"/>
        <path d="M82 72 q 0 4 -4 4"/>
        <path d="M82 72 q 0 4 4 4"/>
        <!-- whiskers -->
        <path d="M66 72 l -10 -2"/><path d="M66 74 l -10 2"/>
        <path d="M96 72 l 10 -2"/><path d="M96 74 l 10 2"/>
        <!-- tail curling over body -->
        <path d="M168 80 Q 186 74, 182 58 Q 176 46, 162 52"/>
        <!-- Zzz -->
        <text x="130" y="30" font-family="Georgia, serif" font-size="11" fill="currentColor" stroke="none" font-style="italic">z</text>
        <text x="142" y="22" font-family="Georgia, serif" font-size="15" fill="currentColor" stroke="none" font-style="italic">z</text>
        <text x="158" y="12" font-family="Georgia, serif" font-size="20" fill="currentColor" stroke="none" font-style="italic">z</text>
      </svg>
    `;

    el.innerHTML = `
      <div class="wip-wrap">
        ${catSvg}
        <div class="wip-title"><span class="accent">${asset}</span> <span class="wip-tf">${tf}</span></div>
        <div class="wip-msg">Страница на реконструкции</div>
        <div class="wip-sub">Стратегия ещё спит. Зайдите позже.</div>
      </div>
    `;
    el.dataset.built = '1';
}

// ============================================================
// ОБЗОР (legacy — не используется, оставлено для отката)
// ============================================================
async function loadOverview() {
    const el = document.getElementById('panel-overview');
    el.innerHTML = '<div class="loading">Загрузка статистики сбора данных...</div>';

    try {
        const stats = await fetchJSON('/api/collector-stats?_t=' + Date.now());
        const lat = await fetchJSON('/api/latency').catch(() => ({rtt_clob_ms:'?', min_safe_t:'?'}));
        renderCollectorStats(el, stats, lat);
        return;
    } catch(e) {
        el.innerHTML = `<div class="no-data"><h3>Ошибка</h3><p>${e.message}</p></div>`;
        return;
    }

    // Unreachable legacy code below
    try {
        const [sessions, summary, ev] = await Promise.all([
            getAllSessions(),
            fetchJSON('/api/summary'),
            fetchJSON('/api/sniper/ev'),
        ]);
        let lat = {rtt_clob_ms: '?', rtt_polygon_ms: '?', rtt_gamma_ms: '?', min_safe_t: '?'};
        try { lat = await fetchJSON('/api/latency'); } catch(e) { /* latency timeout ok */ }

        if (!sessions.length) {
            el.innerHTML = '<div class="no-data"><h3>Нет данных</h3><p>Коллектор работает, ожидайте первую завершённую сессию (~15 мин)</p></div>';
            return;
        }

        const completed = sessions.filter(s => s.outcome);
        const active15 = sessions.filter(s => !s.outcome && s.market_type === '15m');
        const active5 = sessions.filter(s => !s.outcome && s.market_type === '5m');
        const c15 = completed.filter(s => s.market_type === '15m');
        const c5 = completed.filter(s => s.market_type === '5m');
        const total = completed.length;

        // Find best EV entry
        let bestT = null, bestEV = -999;
        for (const [t, d] of Object.entries(ev)) {
            if (d && d.ev_maker > bestEV) { bestEV = d.ev_maker; bestT = t; }
        }

        // Recent sessions for table
        const recent = [...completed].reverse().slice(0, 15);

        // BTC price history from sessions
        const btcPrices = completed.map(s => ({ts: s.ts_end, close: s.btc_close})).filter(s => s.close);

        el.innerHTML = `
            <div class="grid-4">
                <div class="card"><div class="stat-box">
                    <div class="value blue">${c15.length}</div>
                    <div class="label">15М сессий</div>
                    <div class="sub">${active15.length ? 'Live: '+active15.length : ''} Up:${c15.filter(s=>s.outcome==='Up').length} Down:${c15.filter(s=>s.outcome==='Down').length}</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value" style="color:#ffa726">${c5.length}</div>
                    <div class="label">5М сессий</div>
                    <div class="sub">${active5.length ? 'Live: '+active5.length : ''} Up:${c5.filter(s=>s.outcome==='Up').length} Down:${c5.filter(s=>s.outcome==='Down').length}</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value">${lat.rtt_clob_ms}<span class="dim">мс</span></div>
                    <div class="label">CLOB API задержка</div>
                    <div class="sub">Мин. T-offset: T-${lat.min_safe_t}с</div>
                </div></div>
                <div class="card ${bestEV > 0 ? 'highlight' : ''}"><div class="stat-box">
                    <div class="value ${bestEV > 0 ? 'green' : 'red'}">${bestT ? `T-${bestT}с` : '—'}</div>
                    <div class="label">Лучший T-offset (Maker)</div>
                    <div class="sub">${bestEV !== -999 ? bestEV.toFixed(1) + 'ц/шер EV' : 'мало данных'}</div>
                </div></div>
            </div>

            ${[...active15, ...active5].map(a => `
            <div class="card highlight">
                <h3>Live: ${a.slug.replace('btc-updown-','')} <span class="badge" style="background:${a.market_type==='15m'?'rgba(79,195,247,0.2);color:#4fc3f7':'rgba(255,167,38,0.2);color:#ffa726'}">${a.market_type?.toUpperCase()}</span></h3>
                <div class="grid-4">
                    <div class="stat-box"><div class="value">${a.ticks_count}</div><div class="label">Тиков</div></div>
                    <div class="stat-box"><div class="value">$${a.btc_open?.toFixed(0) || '?'}</div><div class="label">BTC Open</div></div>
                    <div class="stat-box"><div class="value">${fmtTime(a.ts_start)}</div><div class="label">Начало</div></div>
                    <div class="stat-box"><div class="value">${fmtTime(a.ts_end)}</div><div class="label">Конец</div></div>
                </div>
            </div>`).join('')}

            <div class="grid-2">
                <div class="card">
                    <h3>Последние сессии</h3>
                    <table>
                        <tr><th>Рынок</th><th>Время</th><th>Исход</th><th>BTC Open, $</th><th>BTC Close, $</th><th>Дельта, %</th><th>Тиков, шт</th></tr>
                        ${recent.map(s => {
                            const delta = s.btc_close && s.btc_open ? ((s.btc_close - s.btc_open) / s.btc_open * 100) : 0;
                            const mt = s.market_type || '?';
                            return `<tr>
                                <td><span class="badge" style="background:${mt==='15m'?'rgba(79,195,247,0.2);color:#4fc3f7':'rgba(255,167,38,0.2);color:#ffa726'}">${mt.toUpperCase()}</span></td>
                                <td>${fmtTime(s.ts_start)}-${fmtTime(s.ts_end)}</td>
                                <td><span class="badge ${s.outcome?.toLowerCase()}">${s.outcome}</span></td>
                                <td>$${s.btc_open?.toFixed(0)}</td>
                                <td>$${s.btc_close?.toFixed(0)}</td>
                                <td class="${delta >= 0 ? 'green' : 'red'}">${delta >= 0 ? '+' : ''}${delta.toFixed(3)}%</td>
                                <td>${s.ticks_count}</td>
                            </tr>`;
                        }).join('')}
                    </table>
                </div>
                <div class="card">
                    <h3>EV по T-offset (центы/шер)</h3>
                    <canvas id="overview-ev" height="250"></canvas>
                    <table style="margin-top:12px">
                        <tr><th>T-offset, с</th><th>Точность, %</th><th>Цена, $</th><th>EV Taker, ц</th><th>EV Maker, ц</th></tr>
                        ${Object.entries(ev).filter(([,d])=>d).map(([t,d]) => `<tr>
                            <td>T-${t}с</td>
                            <td>${d.accuracy}%</td>
                            <td>${d.median_price}</td>
                            <td class="${d.ev_taker>0?'win':'loss'}">${d.ev_taker}ц</td>
                            <td class="${d.ev_maker>0?'win':'loss'}">${d.ev_maker}ц</td>
                        </tr>`).join('')}
                    </table>
                </div>
            </div>
            ${methodologyCard('overview')}
        `;

        drawEVBars('overview-ev', ev);
        updateHeaderStats(summary, lat);
    } catch(e) {
        console.error('Overview error:', e);
        el.innerHTML = `<div class="no-data"><h3>Ошибка загрузки</h3><p>${e.message}</p><p style="color:#666;margin-top:8px">Проверьте консоль браузера (F12). API: <a href="/api/summary" style="color:#4fc3f7">/api/summary</a></p></div>`;
    }
}

function renderCollectorStats(el, stats, lat) {
    const m15 = stats.m15 || {};
    const m5 = stats.m5 || {};

    const healthColor = stats.collector_alive ? '#4caf50' : '#ef5350';
    const healthText = stats.collector_alive ? '● РАБОТАЕТ' : '● НЕ ОТВЕЧАЕТ';
    const hbAge = stats.collector_heartbeat_age;

    const fmtTime = (ts) => ts ? new Date(ts * 1000).toLocaleString('ru-RU', {day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}) : '—';

    const marketBlock = (m, label, color, expected) => {
        if (!m.total) return `<div class="card"><div class="no-data">${label}: нет данных</div></div>`;

        const covColor = m.coverage_pct > 95 ? '#4caf50' : m.coverage_pct > 80 ? '#ffd54f' : '#ef5350';
        const errColor = m.clob_error_rate < 1 ? '#4caf50' : m.clob_error_rate < 5 ? '#ffd54f' : '#ef5350';

        return `
        <div class="card" style="border-color:${color}">
            <h3 style="color:${color}">${label} — статистика сбора</h3>

            <div class="grid-4" style="margin-bottom:12px">
                <div class="stat-box">
                    <div class="value">${m.total}</div>
                    <div class="label">Всего сессий</div>
                    <div class="sub">${m.completed} готово · ${m.active} активно</div>
                </div>
                <div class="stat-box">
                    <div class="value" style="color:${covColor}">${m.coverage_pct}%</div>
                    <div class="label">Покрытие тиков</div>
                    <div class="sub">${m.total_ticks_collected.toLocaleString('ru-RU')} / ${m.total_ticks_expected.toLocaleString('ru-RU')}</div>
                </div>
                <div class="stat-box">
                    <div class="value">${m.avg_ticks}</div>
                    <div class="label">Ср. тиков/сессия</div>
                    <div class="sub">ожидается: ${m.expected_ticks}</div>
                </div>
                <div class="stat-box">
                    <div class="value" style="color:${errColor}">${m.clob_error_rate}%</div>
                    <div class="label">CLOB ошибок</div>
                    <div class="sub">${m.clob_null_ticks} null из ${m.clob_total_ticks.toLocaleString('ru-RU')}</div>
                </div>
            </div>

            <div class="grid-3" style="margin-bottom:12px">
                <div class="stat-box">
                    <div class="value green" style="font-size:20px">${m.sessions_full}</div>
                    <div class="label">Полных (≥95%)</div>
                </div>
                <div class="stat-box">
                    <div class="value yellow" style="font-size:20px">${m.sessions_partial}</div>
                    <div class="label">Частичных (10-95%)</div>
                </div>
                <div class="stat-box">
                    <div class="value red" style="font-size:20px">${m.sessions_empty}</div>
                    <div class="label">Пустых (&lt;10%)</div>
                </div>
            </div>

            <div class="progress-bar" style="height:8px;margin-bottom:8px">
                <div style="height:100%;display:flex">
                    <div style="background:#4caf50;width:${m.completed?(m.sessions_full/m.completed*100):0}%"></div>
                    <div style="background:#ffd54f;width:${m.completed?(m.sessions_partial/m.completed*100):0}%"></div>
                    <div style="background:#ef5350;width:${m.completed?(m.sessions_empty/m.completed*100):0}%"></div>
                </div>
            </div>

            <div class="dim" style="font-size:11px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px">
                <span>Первая: ${fmtTime(m.first_ts)}</span>
                <span>Последняя: ${fmtTime(m.last_ts)}</span>
                ${m.missing_count ? `<span class="red">Пропущено: ${m.missing_count}</span>` : '<span class="green">Без пропусков</span>'}
            </div>
        </div>`;
    };

    // Bad sessions table
    const allBad = [...(m15.recent_bad||[]).map(s=>({...s,market:'15М',color:'#4fc3f7'})),
                    ...(m5.recent_bad||[]).map(s=>({...s,market:'5М',color:'#ffa726'}))];
    allBad.sort((a,b) => (b.ts_start||0) - (a.ts_start||0));

    el.innerHTML = `
        <div class="card highlight" style="border-color:${healthColor}">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
                <div>
                    <h3 style="margin:0">СТАТУС КОЛЛЕКТОРА</h3>
                    <div style="font-size:22px;font-weight:700;margin-top:4px;color:${healthColor}">${healthText}</div>
                    <div class="dim" style="font-size:11px;margin-top:2px">
                        ${hbAge!=null ? `Heartbeat: ${hbAge}с назад` : 'Heartbeat отсутствует'}
                        ${stats.bot_last_action ? ` · ${stats.bot_last_action}` : ''}
                    </div>
                </div>
                <div style="display:flex;gap:16px;flex-wrap:wrap;font-size:13px">
                    <div>BTC: <b>$${stats.bot_current_btc ? stats.bot_current_btc.toFixed(0) : '—'}</b></div>
                    <div>CLOB RTT: <b>${lat.rtt_clob_ms}мс</b></div>
                    <div>Файлов: <b>${stats.total_files}</b></div>
                    <div>Объём: <b>${stats.total_mb} МБ</b></div>
                </div>
            </div>
        </div>

        <div class="grid-2">
            ${marketBlock(m15, '15М', '#4fc3f7', 900)}
            ${marketBlock(m5, '5М', '#ffa726', 300)}
        </div>

        ${allBad.length ? `
        <div class="card">
            <h3>Сессии с проблемами (${allBad.length})</h3>
            <div style="max-height:400px;overflow-y:auto">
            <table>
                <tr>
                    <th>Рынок</th><th>Время</th><th>Slug</th><th>Исход</th>
                    <th>Тиков</th><th>Ожидалось</th><th>Покрытие</th><th>CLOB null</th>
                </tr>
                ${allBad.map(b => `<tr>
                    <td><span class="badge" style="background:${b.color}20;color:${b.color}">${b.market}</span></td>
                    <td>${b.time}</td>
                    <td class="dim" style="font-size:10px">${b.slug.replace('btc-updown-','')}</td>
                    <td><span class="badge ${b.outcome?.toLowerCase()}">${b.outcome||'—'}</span></td>
                    <td class="${b.ticks<100?'red':b.ticks<b.expected*0.8?'yellow':''}">${b.ticks}</td>
                    <td>${b.expected}</td>
                    <td class="${b.coverage_pct<80?'red':b.coverage_pct<95?'yellow':'green'}">${b.coverage_pct}%</td>
                    <td class="${b.clob_null>10?'red':''}">${b.clob_null}</td>
                </tr>`).join('')}
            </table>
            </div>
        </div>` : '<div class="card"><div class="dim" style="text-align:center;padding:20px">Все сессии в норме ✓</div></div>'}

        ${(m15.missing_count || m5.missing_count) ? `
        <div class="card">
            <h3 class="red">Пропущенные сессии</h3>
            <div class="grid-2">
                ${m15.missing_count ? `
                <div>
                    <div class="dim" style="font-size:11px;margin-bottom:6px">15М (${m15.missing_count} пропусков):</div>
                    ${m15.missing_sessions.map(ms => `<span class="badge" style="background:rgba(239,83,80,0.2);color:#ef5350;margin:2px">${ms.time}</span>`).join(' ')}
                </div>` : '<div></div>'}
                ${m5.missing_count ? `
                <div>
                    <div class="dim" style="font-size:11px;margin-bottom:6px">5М (${m5.missing_count} пропусков):</div>
                    ${m5.missing_sessions.map(ms => `<span class="badge" style="background:rgba(239,83,80,0.2);color:#ef5350;margin:2px">${ms.time}</span>`).join(' ')}
                </div>` : '<div></div>'}
            </div>
        </div>` : ''}

        <div class="card">
            <h3>Методичка: статистика сбора данных</h3>
            <div style="font-size:12px;color:#888;line-height:1.6">
                <p><b>Что показывает эта страница:</b> здоровье коллектора данных и качество собранной статистики.</p>

                <p><b>Ключевые метрики:</b></p>
                <ul style="margin-left:20px;line-height:1.8">
                    <li><b>Статус коллектора</b> — зелёный если heartbeat ≤ 10с. Бот пишет время в state каждую секунду.</li>
                    <li><b>Покрытие тиков</b> = собрано / ожидалось. 15М окно = 900 тиков (15×60), 5М = 300 тиков. &gt;95% — норма, 80-95% — частичная потеря, &lt;80% — критично.</li>
                    <li><b>CLOB ошибок %</b> — доля тиков где <code>up_mid = null</code> (API не ответил). &lt;1% — норма, &gt;5% — проблема с CLOB или прокси.</li>
                    <li><b>Полные / Частичные / Пустые</b> — распределение завершённых сессий по качеству сбора.</li>
                    <li><b>Пропущенные сессии</b> — окна которых нет в файлах между первой и последней. Означает что коллектор не работал в это время.</li>
                    <li><b>Таблица проблем</b> — сессии с покрытием &lt;95% для анализа причин.</li>
                </ul>

                <p><b>Обновление:</b> каждую минуту.</p>
            </div>
        </div>
    `;

    updateHeaderStats({m15:{total:m15.total},m5:{total:m5.total},active_15m:m15.active,active_5m:m5.active}, lat);
}

function updateHeaderStats(summary, lat, active) {
    const hdr = document.getElementById('summary-stats');
    if (!hdr) return;
    const m15 = summary.m15 || {};
    const m5 = summary.m5 || {};
    hdr.innerHTML = `
        <div class="item"><span>15М</span> <span class="val">${m15.total||0}</span></div>
        <div class="item"><span>5М</span> <span class="val" style="color:#ffa726">${m5.total||0}</span></div>
        <div class="item"><span>CLOB</span> <span class="val">${lat.rtt_clob_ms||'—'}мс</span></div>
        ${(summary.active_15m || summary.active_5m) ? `<div class="item"><span>Live</span> <span class="val" style="color:#4caf50">${summary.active_15m?'15М':''}${summary.active_15m&&summary.active_5m?'+':''}${summary.active_5m?'5М':''}</span></div>` : ''}
    `;
}

function drawEVBars(canvasId, data) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 220; canvas.width = W; canvas.height = H;
    const pad = {top:20, right:20, bottom:35, left:45};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    const entries = Object.entries(data).filter(([,d])=>d).map(([t,d])=>({t:+t, taker:d.ev_taker, maker:d.ev_maker}));
    if (!entries.length) return;

    const vals = entries.flatMap(e => [e.taker, e.maker]);
    const maxV = Math.max(...vals, 2);
    const minV = Math.min(...vals, -2);
    const range = maxV - minV || 1;
    const barW = Math.min(30, cw / entries.length / 3);

    // Zero line
    const y0 = pad.top + (1 - (0-minV)/range) * ch;
    ctx.strokeStyle = '#444'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.left, y0); ctx.lineTo(pad.left+cw, y0); ctx.stroke();

    entries.forEach((e, i) => {
        const x = pad.left + (i + 0.5) / entries.length * cw;

        // Taker bar
        const yt = pad.top + (1 - (e.taker-minV)/range) * ch;
        ctx.fillStyle = e.taker >= 0 ? 'rgba(239,83,80,0.7)' : 'rgba(239,83,80,0.3)';
        ctx.fillRect(x - barW - 1, Math.min(y0, yt), barW, Math.abs(yt - y0));

        // Maker bar
        const ym = pad.top + (1 - (e.maker-minV)/range) * ch;
        ctx.fillStyle = e.maker >= 0 ? 'rgba(76,175,80,0.7)' : 'rgba(76,175,80,0.3)';
        ctx.fillRect(x + 1, Math.min(y0, ym), barW, Math.abs(ym - y0));

        // Label
        ctx.fillStyle = '#888'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('T-'+e.t, x, H - 8);
    });

    // Y axis
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('0', pad.left-5, y0+3);
    ctx.fillText(maxV.toFixed(0)+'ц', pad.left-5, pad.top+10);
    if (minV < 0) ctx.fillText(minV.toFixed(0)+'ц', pad.left-5, H-pad.bottom);

    // Legend
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ef5350'; ctx.fillRect(W-120, 5, 10, 10);
    ctx.fillStyle = '#aaa'; ctx.fillText('Taker', W-106, 14);
    ctx.fillStyle = '#4caf50'; ctx.fillRect(W-60, 5, 10, 10);
    ctx.fillStyle = '#aaa'; ctx.fillText('Maker', W-46, 14);
}

// ============================================================
// TRADING BOT (новая вкладка, заменила Live)
// ============================================================
let botTimer = null;
let botInitialized = false;
let botCurrentSlug = null;
let botLastTickCount = 0;

async function loadBot() {
    const el = document.getElementById('panel-bot');
    if (botTimer) { clearInterval(botTimer); botTimer = null; }
    botInitialized = false;
    botCurrentSlug = null;
    botLastTickCount = 0;
    // Reset TV chart on panel re-entry
    disposeBotChart();

    const refresh = async () => {
        try {
            const d = await fetchJSON('/api/bot/state?_t=' + Date.now());
            if (!botInitialized) {
                await renderBot(el, d);
                botInitialized = true;
            } else {
                await updateBot(el, d);
            }
        } catch(e) {
            console.error('Bot refresh error:', e);
        }
    };
    el.innerHTML = '<div class="loading">Загрузка бота...</div>';
    await refresh();
    // 2 sec instead of 1 — less CPU load, still feels live
    botTimer = setInterval(() => {
        if (document.querySelector('#panel-bot.active')) refresh();
        else { clearInterval(botTimer); botTimer = null; }
    }, 2000);
}

/**
 * Lightweight update — only updates values, doesn't rebuild DOM.
 * Chart is redrawn ONLY if new ticks arrived or session changed.
 */
async function updateBot(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const trades = data.recent_trades || [];

    // If session changed or config changed drastically — full re-render
    if (s.current_slug !== botCurrentSlug || el.dataset.paperMode !== String(c.paper_mode) || el.dataset.enabled !== String(c.enabled)) {
        await renderBot(el, data);
        return;
    }

    // === Update values only ===
    const now = Date.now() / 1000;
    const hbAge = s.last_heartbeat ? Math.floor(now - s.last_heartbeat) : 999;
    const mm = Math.floor((s.time_left || 0) / 60);
    const ss = (s.time_left || 0) % 60;

    const setText = (sel, val) => { const e = el.querySelector(sel); if (e && e.textContent !== val) e.textContent = val; };
    const setHTML = (sel, html) => { const e = el.querySelector(sel); if (e) e.innerHTML = html; };

    setText('[data-field="hb"]', `Heartbeat: ${hbAge}с назад · ${s.last_action || 'idle'}`);
    setText('[data-field="time-left"]', `${mm}:${String(ss).padStart(2,'0')}`);
    setText('[data-field="btc"]', s.current_btc ? '$' + s.current_btc.toFixed(0) : '—');

    const delta = s.current_delta || 0;
    const deltaEl = el.querySelector('[data-field="delta"]');
    if (deltaEl) {
        deltaEl.textContent = (delta>0?'+':'') + delta.toFixed(4) + '%';
        deltaEl.className = 'value ' + (delta > 0.02 ? 'green' : delta < -0.02 ? 'red' : '');
        deltaEl.style.fontSize = '20px';
    }

    setText('[data-field="up-mid"]', s.current_up_mid ? s.current_up_mid.toFixed(3) : '—');
    setText('[data-field="down-mid"]', s.current_down_mid ? s.current_down_mid.toFixed(3) : '—');

    const leader = (s.current_up_mid || 0) > (s.current_down_mid || 0) ? 'UP' : 'DOWN';
    const leaderPct = Math.max(s.current_up_mid || 0, s.current_down_mid || 0);
    const leaderEl = el.querySelector('[data-field="leader"]');
    if (leaderEl) {
        leaderEl.textContent = leader;
        leaderEl.style.color = leader === 'UP' ? '#4caf50' : '#ef5350';
    }
    setText('[data-field="leader-pct"]', `Лидер ${(leaderPct*100).toFixed(1)}%`);

    // Bank / PnL
    setText('[data-field="bank"]', '$' + (s.bank||0).toFixed(2));
    const pnlToday = s.pnl_today || 0;
    const pnlTodayEl = el.querySelector('[data-field="pnl-today"]');
    if (pnlTodayEl) {
        pnlTodayEl.textContent = (pnlToday>0?'+':'') + '$' + pnlToday.toFixed(2);
        pnlTodayEl.className = 'value ' + (pnlToday>0?'green':pnlToday<0?'red':'');
    }
    const wlEl = el.querySelector('[data-field="wl"]');
    if (wlEl) wlEl.innerHTML = `${s.wins||0}/${s.losses||0}<span class="dim" style="font-size:14px">/${s.skipped||0}</span>`;
    const pnlTotal = s.total_pnl || 0;
    const pnlTotalEl = el.querySelector('[data-field="pnl-total"]');
    if (pnlTotalEl) {
        pnlTotalEl.textContent = (pnlTotal>0?'+':'') + '$' + pnlTotal.toFixed(2);
        pnlTotalEl.className = 'value ' + (pnlTotal>0?'green':pnlTotal<0?'red':'');
    }

    // ROI / Sharpe
    const m = calcRoiSharpe(data.recent_trades, c.capital || 100);
    const roiEl = el.querySelector('[data-field="roi"]');
    if (roiEl) {
        roiEl.textContent = (m.roi>0?'+':'') + m.roi.toFixed(2) + '%';
        roiEl.className = 'value ' + (m.roi>0?'green':m.roi<0?'red':'');
    }
    const shEl = el.querySelector('[data-field="sharpe"]');
    if (shEl) {
        shEl.textContent = m.sharpe.toFixed(3);
        shEl.className = 'value ' + (m.sharpe>0.15?'green':m.sharpe>0.05?'yellow':m.sharpe<0?'red':'');
    }

    // Chart: refetch every 2 seconds (file is saved every 3 sec on server)
    if (!el.dataset.lastChartUpdate || now - +el.dataset.lastChartUpdate > 2) {
        el.dataset.lastChartUpdate = now;
        if (s.current_slug) {
            try {
                const detail = await fetchJSON('/api/sessions/' + s.current_slug + '?_t=' + Date.now());
                const tickCount = (detail.ticks || []).length;
                const myTrades = trades.filter(t => t.slug === s.current_slug);
                const tradeCount = myTrades.length;
                const lastTradeCount = +(el.dataset.lastTradeCount || 0);
                // TradingView chart handles updates efficiently — update on every refresh when new ticks
                if (tickCount !== botLastTickCount || tradeCount !== lastTradeCount) {
                    botLastTickCount = tickCount;
                    el.dataset.lastTradeCount = tradeCount;
                    drawPolymarketChart(detail, myTrades);
                }
            } catch(e) {}
        }
    }
}

async function renderBot(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const trades = data.recent_trades || [];
    const isPaper = c.paper_mode;
    const isEnabled = c.enabled;
    const modeColor = isPaper ? '#ffa726' : '#ef5350';
    const modeText = isPaper ? 'PAPER' : 'LIVE';

    // Save state for updateBot
    botCurrentSlug = s.current_slug;
    el.dataset.paperMode = String(c.paper_mode);
    el.dataset.enabled = String(c.enabled);
    el.dataset.currentSlug = s.current_slug || '';
    el.dataset.lastChartUpdate = Date.now() / 1000;

    // Current session status
    const mm = Math.floor((s.time_left || 0) / 60);
    const ss = (s.time_left || 0) % 60;
    const timeLeft = `${mm}:${String(ss).padStart(2,'0')}`;
    const delta = s.current_delta || 0;
    const deltaClass = delta > 0.02 ? 'green' : delta < -0.02 ? 'red' : '';
    const leader = (s.current_up_mid || 0) > (s.current_down_mid || 0) ? 'UP' : 'DOWN';
    const leaderColor = leader === 'UP' ? '#4caf50' : '#ef5350';
    const leaderPct = Math.max(s.current_up_mid || 0, s.current_down_mid || 0);

    // Bot heartbeat freshness
    const now = Date.now() / 1000;
    const hbAge = s.last_heartbeat ? Math.floor(now - s.last_heartbeat) : 999;
    const botAlive = hbAge < 5;

    // Find trades on current slug for chart markers
    const currentSlug = s.current_slug;
    const myTrades = trades.filter(t => t.slug === currentSlug);

    el.innerHTML = `
        <!-- STATUS BAR + CONTROLS -->
        <div class="card highlight" style="border-color:${isEnabled?'#4caf50':'#555'}">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
                <div>
                    <h3 style="margin:0;font-size:14px">СТАТУС БОТА</h3>
                    <div style="font-size:24px;font-weight:700;margin-top:4px">
                        ${botAlive ? `<span class="${isEnabled?'green':'dim'}">${isEnabled ? '● АКТИВЕН' : '○ ВЫКЛЮЧЕН'}</span>` : '<span class="red">● НЕ ОТВЕЧАЕТ</span>'}
                        <span class="badge" style="background:${modeColor}20;color:${modeColor};margin-left:8px;font-size:12px;padding:4px 10px">${modeText}</span>
                    </div>
                    <div class="dim" style="font-size:11px;margin-top:4px" data-field="hb">Heartbeat: ${hbAge}с назад · ${s.last_action || 'idle'}</div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                    <button onclick="toggleBot()" style="background:${isEnabled?'#ef5350':'#4caf50'};color:#fff;border:none;padding:10px 20px;border-radius:6px;font-weight:700;cursor:pointer;font-size:14px">
                        ${isEnabled ? '⏸ СТОП' : '▶ СТАРТ'}
                    </button>
                    ${isPaper
                        ? '<button onclick="switchToLive()" style="background:#ef5350;color:#fff;border:none;padding:10px 20px;border-radius:6px;font-weight:700;cursor:pointer;font-size:14px">⚠ GO LIVE</button>'
                        : '<button onclick="switchToPaper()" style="background:#ffa726;color:#0a0a0f;border:none;padding:10px 20px;border-radius:6px;font-weight:700;cursor:pointer;font-size:14px">↩ PAPER</button>'
                    }
                </div>
            </div>
        </div>

        <!-- CONTROL PANEL: always visible -->
        <div class="card">
            <h3>ПУЛЬТ УПРАВЛЕНИЯ</h3>
            <div class="controls" style="margin-bottom:10px">
                <label>Рынок: <select id="cfg-market" onchange="saveBotConfig()">
                    <option value="5m" ${c.market_type==='5m'?'selected':''}>5М</option>
                    <option value="15m" ${c.market_type==='15m'?'selected':''}>15М</option>
                </select></label>
                <label>T-offset, с: <input id="cfg-toff" type="number" min="1" max="210" value="${c.t_offset||15}" style="width:70px" onchange="saveBotConfig()"></label>
                <label>Макс.цена, $: <input id="cfg-maxp" type="number" step="0.01" min="0.5" max="1.0" value="${c.max_entry_price||0.95}" style="width:70px" onchange="saveBotConfig()"></label>
                <label>Мин.маржа, %: <input id="cfg-marg" type="number" step="0.5" min="0" max="50" value="${c.min_margin_pct||5}" style="width:70px" onchange="saveBotConfig()"></label>
                <label>Мин.дельта, %: <input id="cfg-delta" type="number" step="0.005" min="0" max="1" value="${c.min_btc_delta_pct||0}" style="width:80px" onchange="saveBotConfig()"></label>
            </div>
            <div class="controls" style="margin-bottom:10px">
                <label>Ордер: <select id="cfg-order" onchange="saveBotConfig()">
                    <option value="maker" ${c.order_type==='maker'?'selected':''}>Maker (0%)</option>
                    <option value="taker" ${c.order_type==='taker'?'selected':''}>Taker (1.8%)</option>
                </select></label>
                <label>Размер: <select id="cfg-size-mode" onchange="saveBotConfig()">
                    <option value="fixed" ${c.trade_size_mode==='fixed'?'selected':''}>Фикс. шеры</option>
                    <option value="half_kelly" ${c.trade_size_mode==='half_kelly'?'selected':''}>Half-Kelly</option>
                    <option value="quarter_kelly" ${c.trade_size_mode==='quarter_kelly'?'selected':''}>Quarter-Kelly</option>
                </select></label>
                <label>Шеров: <input id="cfg-shares" type="number" min="1" max="1000" value="${c.fixed_shares||5}" style="width:70px" onchange="saveBotConfig()"></label>
                <label>Капитал, $: <input id="cfg-cap" type="number" min="10" max="100000" value="${c.capital||100}" style="width:90px" onchange="saveBotConfig()"></label>
            </div>
            <div class="controls">
                <label>Макс. убыток/день, $: <input id="cfg-maxloss" type="number" min="1" max="10000" value="${c.max_loss_per_day||20}" style="width:90px" onchange="saveBotConfig()"></label>
                <label>Макс. сделок/день: <input id="cfg-maxtrades" type="number" min="1" max="500" value="${c.max_trades_per_day||50}" style="width:80px" onchange="saveBotConfig()"></label>
                <label><input id="cfg-vpn" type="checkbox" ${c.use_vpn_for_orders?'checked':''} onchange="saveBotConfig()"> VPN для ордеров</label>
                <span class="dim" style="font-size:11px">Изменения применяются мгновенно</span>
            </div>
        </div>

        <div class="grid-4">
            <div class="card"><div class="stat-box">
                <div class="value" style="color:${modeColor}" data-field="bank">$${(s.bank||0).toFixed(2)}</div>
                <div class="label">Банк</div>
                <div class="sub">начало: $${c.capital||100}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.pnl_today||0)>0?'green':(s.pnl_today||0)<0?'red':''}" data-field="pnl-today">${(s.pnl_today||0)>0?'+':''}$${(s.pnl_today||0).toFixed(2)}</div>
                <div class="label">P&L сегодня</div>
                <div class="sub">${s.trades_today||0} / ${c.max_trades_per_day||50} сделок</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" data-field="wl">${s.wins||0}/${s.losses||0}<span class="dim" style="font-size:14px">/${s.skipped||0}</span></div>
                <div class="label">W / L / Skip</div>
                <div class="sub">${s.total_trades ? (s.wins/s.total_trades*100).toFixed(1)+'% WR · ' : ''}${(s.total_trades+s.skipped) ? (s.total_trades/(s.total_trades+(s.skipped||0))*100).toFixed(0)+'% сигналов' : '—'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.total_pnl||0)>0?'green':(s.total_pnl||0)<0?'red':''}" data-field="pnl-total">${(s.total_pnl||0)>0?'+':''}$${(s.total_pnl||0).toFixed(2)}</div>
                <div class="label">P&L всего</div>
                <div class="sub">${s.total_trades||0} сделок</div>
            </div></div>
        </div>

        ${(() => {
            const m = calcRoiSharpe(trades, c.capital || 100);
            const roiCls = m.roi > 0 ? 'green' : m.roi < 0 ? 'red' : '';
            const shCls = m.sharpe > 0.15 ? 'green' : m.sharpe > 0.05 ? 'yellow' : m.sharpe < 0 ? 'red' : '';
            return `
            <div class="grid-2">
                <div class="card"><div class="stat-box">
                    <div class="value ${roiCls}" data-field="roi">${m.roi>0?'+':''}${m.roi.toFixed(2)}%</div>
                    <div class="label">ROI</div>
                    <div class="sub">от капитала $${(c.capital||100).toFixed(0)} · ${m.n} сделок</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value ${shCls}" data-field="sharpe">${m.sharpe.toFixed(3)}</div>
                    <div class="label">Коэф. Шарпа (на сделку)</div>
                    <div class="sub">&lt;0 убыток · 0.05-0.15 приемл · &gt;0.15 хорошо</div>
                </div></div>
            </div>
            `;
        })()}

        <div class="grid-6">
            <div class="card"><div class="stat-box">
                <div class="value" style="font-size:20px" data-field="btc">$${s.current_btc ? s.current_btc.toFixed(0) : '—'}</div>
                <div class="label">BTC</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${deltaClass}" style="font-size:20px" data-field="delta">${delta>0?'+':''}${delta.toFixed(4)}%</div>
                <div class="label">Дельта</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value green" style="font-size:20px" data-field="up-mid">${s.current_up_mid ? s.current_up_mid.toFixed(3) : '—'}</div>
                <div class="label">UP mid</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value red" style="font-size:20px" data-field="down-mid">${s.current_down_mid ? s.current_down_mid.toFixed(3) : '—'}</div>
                <div class="label">DOWN mid</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" style="font-size:18px;color:${leaderColor}" data-field="leader">${leader}</div>
                <div class="label" data-field="leader-pct">Лидер ${(leaderPct*100).toFixed(1)}%</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value blue" style="font-size:20px;font-variant-numeric:tabular-nums" data-field="time-left">${timeLeft}</div>
                <div class="label">Осталось</div>
            </div></div>
        </div>

        <!-- TRADINGVIEW LIGHTWEIGHT CHARTS -->
        <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                <h3 style="margin:0">График цен токенов (${s.current_slug ? s.current_slug.replace('btc-updown-','') : '—'})</h3>
                <div class="dim" style="font-size:11px">Zoom/pan поддерживается · маркер = вход бота</div>
            </div>
            <div id="bot-tv-chart" style="width:100%;height:340px"></div>
        </div>

        ${s.pending_trade ? `
        <div class="card highlight" style="border-color:#4fc3f7">
            <h3 style="color:#4fc3f7">ОТКРЫТАЯ ПОЗИЦИЯ</h3>
            <div class="grid-4">
                <div class="stat-box"><div class="value" style="font-size:20px;color:${s.pending_trade.side==='Up'?'#4caf50':'#ef5350'}">${s.pending_trade.side}</div><div class="label">Сторона</div></div>
                <div class="stat-box"><div class="value" style="font-size:20px">$${s.pending_trade.price}</div><div class="label">Цена входа</div></div>
                <div class="stat-box"><div class="value" style="font-size:20px">${s.pending_trade.shares}</div><div class="label">Шеров</div></div>
                <div class="stat-box"><div class="value" style="font-size:14px">${s.pending_trade.order_type}</div><div class="label">Тип ордера</div></div>
            </div>
        </div>` : ''}

        <div class="card">
            <h3>Последние сделки бота (${trades.length})</h3>
            ${trades.length === 0 ? '<div class="dim" style="padding:20px;text-align:center">Нет сделок. Бот ждёт сигналов.</div>' : `
            <table>
                <tr><th>Время</th><th>Режим</th><th>Рынок</th><th>Сторона</th><th>Цена</th><th>Шеров</th><th>Исход</th><th>P&L</th><th>Статус</th></tr>
                ${trades.map(t => `<tr>
                    <td>${new Date(t.entered_at*1000).toLocaleTimeString('ru-RU')}</td>
                    <td><span class="badge" style="background:${t.paper?'rgba(255,167,38,0.2);color:#ffa726':'rgba(239,83,80,0.2);color:#ef5350'}">${t.paper?'P':'L'}</span></td>
                    <td>${t.slug ? t.slug.replace('btc-updown-','').substring(0,8) : '?'}</td>
                    <td><span class="badge ${t.side?.toLowerCase()}">${t.side}</span></td>
                    <td>$${t.price?.toFixed(3)}</td>
                    <td>${t.shares}</td>
                    <td>${t.outcome ? `<span class="badge ${t.outcome.toLowerCase()}">${t.outcome}</span>` : '—'}</td>
                    <td class="${t.pnl>0?'win':t.pnl<0?'loss':'dim'}">${t.pnl != null ? (t.pnl>0?'+':'')+'$'+t.pnl.toFixed(3) : '—'}</td>
                    <td class="dim" style="font-size:10px">${t.status}</td>
                </tr>`).join('')}
            </table>`}
        </div>

        ${s.errors && s.errors.length ? `
        <div class="card" style="border-color:#ef5350">
            <h3 class="red">Ошибки</h3>
            ${s.errors.slice(-5).reverse().map(e => `<div class="dim" style="font-size:11px">${new Date(e.ts*1000).toLocaleTimeString('ru-RU')} — ${e.msg}</div>`).join('')}
        </div>` : ''}

        ${methodologyCard('bot')}
    `;

    // Load session data and draw Polymarket-style chart
    if (currentSlug) {
        try {
            const detail = await fetchJSON('/api/sessions/' + currentSlug + '?_t=' + Date.now());
            drawPolymarketChart(detail, myTrades);
        } catch(e) { console.error('Chart load error:', e); }
    }
}

// TradingView chart instance (persistent)
let botTVChart = null;
let botTVUpSeries = null;
let botTVDownSeries = null;
let botTVCurrentSlug = null;
let botTVResizeObs = null;

function disposeBotChart() {
    if (botTVResizeObs) { try { botTVResizeObs.disconnect(); } catch(e){} botTVResizeObs = null; }
    if (botTVChart) { try { botTVChart.remove(); } catch(e){} botTVChart = null; }
    botTVUpSeries = null;
    botTVDownSeries = null;
    botTVCurrentSlug = null;
}

function drawPolymarketChart(session, myTrades) {
    const container = document.getElementById('bot-tv-chart');
    if (!container) return;
    if (typeof LightweightCharts === 'undefined') {
        container.innerHTML = '<div class="dim" style="padding:40px;text-align:center">TradingView библиотека не загружена</div>';
        return;
    }
    const ticks = session.ticks || [];
    if (!ticks.length) return;

    // Initialize chart ONCE per session (not per tick)
    if (!botTVChart || botTVCurrentSlug !== session.slug || !container.querySelector('canvas')) {
        disposeBotChart();
        container.innerHTML = '';
        botTVCurrentSlug = session.slug;

        try {
            botTVChart = LightweightCharts.createChart(container, {
                width: container.clientWidth || 800,
                height: 340,
                layout: {
                    background: { type: 'solid', color: '#16161f' },
                    textColor: '#888',
                    fontSize: 11,
                },
                grid: {
                    vertLines: { color: '#1e1e2e' },
                    horzLines: { color: '#1e1e2e' },
                },
                rightPriceScale: {
                    borderColor: '#2a2a3a',
                    scaleMargins: { top: 0.05, bottom: 0.05 },
                },
                timeScale: {
                    borderColor: '#2a2a3a',
                    timeVisible: true,
                    secondsVisible: true,
                },
                crosshair: {
                    mode: 0, // Normal
                },
                handleScroll: true,
                handleScale: true,
            });

            botTVUpSeries = botTVChart.addAreaSeries({
                topColor: 'rgba(76,175,80,0.35)',
                bottomColor: 'rgba(76,175,80,0.0)',
                lineColor: '#4caf50',
                lineWidth: 2,
                priceFormat: { type: 'price', precision: 3, minMove: 0.001 },
                title: 'UP',
            });

            botTVDownSeries = botTVChart.addLineSeries({
                color: '#ef5350',
                lineWidth: 2,
                priceFormat: { type: 'price', precision: 3, minMove: 0.001 },
                title: 'DOWN',
            });

            // Resize handler — keep reference to disconnect later
            if (window.ResizeObserver) {
                botTVResizeObs = new ResizeObserver(() => {
                    if (botTVChart && container.isConnected) {
                        try { botTVChart.applyOptions({ width: container.clientWidth }); } catch(e){}
                    }
                });
                botTVResizeObs.observe(container);
            }
        } catch(e) {
            console.error('TV chart init error:', e);
            disposeBotChart();
            return;
        }
    }

    // Build data arrays
    const upData = [];
    const downData = [];
    const seenTimes = new Set();
    ticks.forEach(t => {
        const ts = t.ts;
        if (!ts || seenTimes.has(ts)) return;
        seenTimes.add(ts);
        if (t.up_mid != null) upData.push({ time: ts, value: t.up_mid });
        if (t.down_mid != null) downData.push({ time: ts, value: t.down_mid });
    });

    if (upData.length) botTVUpSeries.setData(upData);
    if (downData.length) botTVDownSeries.setData(downData);

    // Trade markers (on both series for visibility)
    if (myTrades && myTrades.length) {
        const upMarkers = [];
        const downMarkers = [];
        myTrades.forEach(trade => {
            const marker = {
                time: Math.floor(trade.entered_at),
                position: 'inBar',
                color: trade.side === 'Up' ? '#4caf50' : '#ef5350',
                shape: trade.side === 'Up' ? 'arrowUp' : 'arrowDown',
                text: `${trade.side} $${trade.price.toFixed(3)} x${trade.shares}`,
            };
            if (trade.side === 'Up') upMarkers.push(marker);
            else downMarkers.push(marker);
        });
        if (upMarkers.length) botTVUpSeries.setMarkers(upMarkers);
        if (downMarkers.length) botTVDownSeries.setMarkers(downMarkers);
    }
}


async function toggleBot() {
    await fetch('/api/bot/toggle', {method:'POST'});
    setTimeout(loadBot, 200);
}

async function toggleBotSettings() {
    const s = document.getElementById('bot-settings');
    if (s) s.style.display = s.style.display === 'none' ? 'block' : 'none';
}

async function saveBotConfig() {
    const cfg = {
        market_type: document.getElementById('cfg-market').value,
        t_offset: +document.getElementById('cfg-toff').value,
        max_entry_price: +document.getElementById('cfg-maxp').value,
        min_margin_pct: +document.getElementById('cfg-marg').value,
        min_btc_delta_pct: +document.getElementById('cfg-delta').value,
        order_type: document.getElementById('cfg-order').value,
        trade_size_mode: document.getElementById('cfg-size-mode').value,
        fixed_shares: +document.getElementById('cfg-shares').value,
        capital: +document.getElementById('cfg-cap').value,
        max_loss_per_day: +document.getElementById('cfg-maxloss').value,
        max_trades_per_day: +document.getElementById('cfg-maxtrades').value,
        use_vpn_for_orders: document.getElementById('cfg-vpn').checked,
    };
    await fetch('/api/bot/config', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify(cfg),
    });
    toggleBotSettings();
    setTimeout(loadBot, 300);
}

async function switchToLive() {
    const password = prompt('⚠ ВНИМАНИЕ: переход в LIVE режим означает реальные ордера с реальными деньгами.\n\nВведите пароль подтверждения:');
    if (!password) return;
    const r = await fetch('/api/bot/live', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({password}),
    });
    const d = await r.json();
    if (d.ok) {
        alert('Переключено в LIVE режим');
    } else {
        alert('Ошибка: ' + (d.error || 'неверный пароль'));
    }
    setTimeout(loadBot, 300);
}

async function switchToPaper() {
    if (!confirm('Переключиться обратно в PAPER режим?')) return;
    await fetch('/api/bot/paper', {method:'POST'});
    setTimeout(loadBot, 300);
}

// ============================================================
// JOYSTICK BOT — lightweight view
// ============================================================
let joyTimer = null;
let joyInitialized = false;

async function loadJoystick() {
    const el = document.getElementById('panel-joystick');
    if (joyTimer) { clearInterval(joyTimer); joyTimer = null; }
    joyInitialized = false;
    el.innerHTML = '<div class="loading">Загрузка Джойстика...</div>';

    const refresh = async () => {
        try {
            const d = await fetchJSON('/api/joystick/state?_t=' + Date.now());
            if (!joyInitialized) {
                renderJoystick(el, d);
                joyInitialized = true;
            } else {
                updateJoystick(el, d);
            }
        } catch(e) { console.error('joy refresh', e); }
    };
    await refresh();
    joyTimer = setInterval(() => {
        if (document.querySelector('#panel-joystick.active')) refresh();
        else { clearInterval(joyTimer); joyTimer = null; }
    }, 1000);
}

function renderJoystick(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const trades = data.recent_trades || [];
    const isPaper = c.paper_mode;
    const isEnabled = c.enabled;
    const modeColor = isPaper ? '#ffa726' : '#ef5350';
    const modeText = isPaper ? 'PAPER' : 'LIVE';
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    const botAlive = hbAge < 5;

    const fmt = (v, d=3) => (v==null||isNaN(v))?'—':(+v).toFixed(d);
    const fmtPct = v => v==null?'—':(v*100).toFixed(1)+'%';

    // Sigma annualized to % for readability
    const sigmaAnnPct = s.sigma_annualized ? (s.sigma_annualized * 100).toFixed(1) + '%' : '—';

    el.innerHTML = `
        <!-- STATUS + CONTROLS -->
        <div class="card highlight" style="border-color:${isEnabled?'#4caf50':'#555'}">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
                <div>
                    <h3 style="margin:0;font-size:14px">ДЖОЙСТИК (Real-Time Binary Option Pricer)</h3>
                    <div style="font-size:22px;font-weight:700;margin-top:4px">
                        ${botAlive ? `<span class="${isEnabled?'green':'dim'}">${isEnabled?'● АКТИВЕН':'○ ВЫКЛЮЧЕН'}</span>` : '<span class="red">● НЕ ОТВЕЧАЕТ</span>'}
                        <span class="badge" style="background:${modeColor}20;color:${modeColor};margin-left:8px;font-size:11px;padding:3px 8px">${modeText}</span>
                    </div>
                    <div class="dim" style="font-size:11px;margin-top:4px" data-j="last-action">${s.last_action || 'idle'} · HB ${hbAge}с</div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                    <button onclick="toggleJoystick()" style="background:${isEnabled?'#ef5350':'#4caf50'};color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">
                        ${isEnabled ? '⏸ СТОП' : '▶ СТАРТ'}
                    </button>
                    ${isPaper
                        ? '<button onclick="joystickGoLive()" style="background:#ef5350;color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">⚠ GO LIVE</button>'
                        : '<button onclick="joystickGoPaper()" style="background:#ffa726;color:#0a0a0f;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">↩ PAPER</button>'
                    }
                </div>
            </div>
        </div>

        <!-- PULT UPRAVLENIYA -->
        <div class="card">
            <h3>Параметры модели</h3>
            <div class="controls">
                <label>Рынок: <select id="j-market" onchange="saveJoystickConfig()">
                    <option value="5m" ${c.market_type==='5m'?'selected':''}>5М</option>
                    <option value="15m" ${c.market_type==='15m'?'selected':''}>15М</option>
                </select></label>
                <label>P threshold: <input id="j-pthresh" type="number" step="0.01" min="0.5" max="0.99" value="${c.p_threshold||0.9}" style="width:70px" onchange="saveJoystickConfig()"></label>
                <label>Min margin: <input id="j-margin" type="number" step="0.005" min="0" max="0.5" value="${c.min_margin||0.03}" style="width:70px" onchange="saveJoystickConfig()"></label>
                <label>Window, с: <input id="j-window" type="number" step="5" min="5" max="120" value="${c.sniper_window||30}" style="width:70px" onchange="saveJoystickConfig()"></label>
                <label>λ EWMA: <input id="j-lambda" type="number" step="0.01" min="0.8" max="0.99" value="${c.ewma_lambda||0.94}" style="width:70px" onchange="saveJoystickConfig()"></label>
                <label>OBI weight: <input id="j-obi" type="number" step="0.1" min="0" max="1" value="${c.obi_weight||0}" style="width:70px" onchange="saveJoystickConfig()"></label>
            </div>
            <div class="controls">
                <label>Ордер: <select id="j-order" onchange="saveJoystickConfig()">
                    <option value="maker" ${c.order_type==='maker'?'selected':''}>Maker (0%)</option>
                    <option value="taker" ${c.order_type==='taker'?'selected':''}>Taker (~1.8%)</option>
                </select></label>
                <label>Size: <select id="j-sizemode" onchange="saveJoystickConfig()">
                    <option value="fixed" ${c.trade_size_mode==='fixed'?'selected':''}>Фикс</option>
                    <option value="half_kelly" ${c.trade_size_mode==='half_kelly'?'selected':''}>Half-Kelly</option>
                    <option value="quarter_kelly" ${c.trade_size_mode==='quarter_kelly'?'selected':''}>Quarter-Kelly</option>
                </select></label>
                <label>Шеров: <input id="j-shares" type="number" min="1" max="1000" value="${c.trade_size||5}" style="width:70px" onchange="saveJoystickConfig()"></label>
                <label>Капитал: $<input id="j-capital" type="number" min="10" max="10000" value="${c.capital||100}" style="width:80px" onchange="saveJoystickConfig()"></label>
                <label>Min Δ: <select id="j-mindelta-mode" onchange="saveJoystickConfig(); toggleMinDeltaUnit()">
                    <option value="usd" ${c.min_delta_mode==='usd'?'selected':''}>USD</option>
                    <option value="pct" ${c.min_delta_mode==='pct'?'selected':''}>%</option>
                </select>
                <input id="j-mindelta-usd" type="number" step="0.5" min="0" max="5000" value="${c.min_delta_usd||5}" style="width:70px;display:${c.min_delta_mode==='pct'?'none':'inline-block'}" onchange="saveJoystickConfig()" placeholder="$">
                <input id="j-mindelta-pct" type="number" step="0.005" min="0" max="5" value="${c.min_delta_pct||0.01}" style="width:70px;display:${c.min_delta_mode==='pct'?'inline-block':'none'}" onchange="saveJoystickConfig()" placeholder="%">
                </label>
                <label>Max loss/день: $<input id="j-maxloss" type="number" min="1" max="10000" value="${c.max_loss_per_day||20}" style="width:80px" onchange="saveJoystickConfig()"></label>
            </div>
        </div>

        <!-- MODEL METRICS -->
        <div class="grid-6">
            <div class="card"><div class="stat-box">
                <div class="value" data-j="btc" style="font-size:20px">$${s.current_btc?s.current_btc.toFixed(0):'—'}</div>
                <div class="label">BTC</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" data-j="delta-usd" style="font-size:18px">${s.current_btc!=null&&s.current_btc_open!=null?((s.current_btc-s.current_btc_open)>0?'+':'')+'$'+(s.current_btc-s.current_btc_open).toFixed(2):'—'}</div>
                <div class="label">Δ от target</div>
                <div class="sub" data-j="delta-pct">${s.current_delta_pct!=null?(s.current_delta_pct>0?'+':'')+s.current_delta_pct.toFixed(4)+'%':'—'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value yellow" data-j="sigma" style="font-size:16px">σ=${fmt(s.sigma, 7)}</div>
                <div class="label">per-sec vol</div>
                <div class="sub" data-j="sigma-ann">${sigmaAnnPct} годовых</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value blue" data-j="d2" style="font-size:20px">${fmt(s.d2, 2)}</div>
                <div class="label">d₂</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${s.p_model>=c.p_threshold?'green':''}" data-j="pmodel" style="font-size:20px">${fmtPct(s.p_model)}</div>
                <div class="label">P_model</div>
                <div class="sub" data-j="edge">edge: ${s.edge!=null?((s.edge>0?'+':'')+(s.edge*100).toFixed(1)+'%'):'—'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value blue" data-j="tau" style="font-size:20px">${s.time_left||0}с</div>
                <div class="label">τ осталось</div>
                <div class="sub" data-j="insnipe">${s.in_sniper_window?'<span class="green">В окне входа</span>':'вне окна'}</div>
            </div></div>
        </div>

        <!-- BINARY OPTION PRICES -->
        <div class="grid-3">
            <div class="card" style="border-color:rgba(76,175,80,0.3)">
                <div class="stat-box">
                    <div class="value green" data-j="up-mid" style="font-size:28px">${s.current_up_mid?'$'+s.current_up_mid.toFixed(3):'—'}</div>
                    <div class="label">UP токен (цена)</div>
                    <div class="sub" data-j="up-margin">${s.current_up_mid?('маржа '+((1-s.current_up_mid)*100).toFixed(1)+'%'):'—'}</div>
                </div>
            </div>
            <div class="card" style="border-color:rgba(239,83,80,0.3)">
                <div class="stat-box">
                    <div class="value red" data-j="down-mid" style="font-size:28px">${s.current_down_mid?'$'+s.current_down_mid.toFixed(3):'—'}</div>
                    <div class="label">DOWN токен (цена)</div>
                    <div class="sub" data-j="down-margin">${s.current_down_mid?('маржа '+((1-s.current_down_mid)*100).toFixed(1)+'%'):'—'}</div>
                </div>
            </div>
            <div class="card">
                <div class="stat-box">
                    <div class="value" data-j="entry-side" style="font-size:18px">${(() => {
                        if (s.p_model == null || s.p_model < c.p_threshold) return '<span class="dim">нет сигнала</span>';
                        const side = (s.current_up_mid||0) > (s.current_down_mid||0) ? 'UP' : 'DOWN';
                        const price = side === 'UP' ? s.current_up_mid : s.current_down_mid;
                        const color = side === 'UP' ? '#4caf50' : '#ef5350';
                        return `<span style="color:${color}">${side}</span> @ $${price?price.toFixed(3):'—'}`;
                    })()}</div>
                    <div class="label">Целевой вход</div>
                    <div class="sub" data-j="entry-reason">${(() => {
                        if (s.p_model == null) return 'σ не готов';
                        if (s.p_model < c.p_threshold) return `P<${(c.p_threshold*100).toFixed(0)}%`;
                        if (!s.in_sniper_window) return `ждём τ≤${c.sniper_window}с`;
                        return '<span class="green">готов к ставке</span>';
                    })()}</div>
                </div>
            </div>
        </div>

        <!-- BANK / PNL -->
        <div class="grid-4">
            <div class="card"><div class="stat-box">
                <div class="value" style="color:${modeColor}" data-j="bank">$${(s.bank||0).toFixed(2)}</div>
                <div class="label">Банк</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.pnl_today||0)>0?'green':(s.pnl_today||0)<0?'red':''}" data-j="pnl-today">${(s.pnl_today||0)>0?'+':''}$${(s.pnl_today||0).toFixed(2)}</div>
                <div class="label">P&L сегодня</div>
                <div class="sub" data-j="trd-today">${s.trades_today||0} / ${c.max_trades_per_day||50}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" data-j="wl">${s.wins||0}/${s.losses||0}<span class="dim" style="font-size:14px">/${s.skipped||0}</span></div>
                <div class="label">W / L / Skip</div>
                <div class="sub" data-j="wl-sub">${s.total_trades?((s.wins/s.total_trades*100).toFixed(1)+'% WR · '):''}${(s.total_trades+(s.skipped||0))?(s.total_trades/(s.total_trades+(s.skipped||0))*100).toFixed(0)+'% сигналов':'—'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.total_pnl||0)>0?'green':(s.total_pnl||0)<0?'red':''}" data-j="pnl-total">${(s.total_pnl||0)>0?'+':''}$${(s.total_pnl||0).toFixed(2)}</div>
                <div class="label">P&L всего</div>
                <div class="sub">${s.total_trades||0} сделок</div>
            </div></div>
        </div>

        ${(() => {
            const m = calcRoiSharpe(trades, c.capital || 100);
            const roiCls = m.roi > 0 ? 'green' : m.roi < 0 ? 'red' : '';
            const shCls = m.sharpe > 0.15 ? 'green' : m.sharpe > 0.05 ? 'yellow' : m.sharpe < 0 ? 'red' : '';
            return `
            <div class="grid-2">
                <div class="card"><div class="stat-box">
                    <div class="value ${roiCls}" data-j="roi">${m.roi>0?'+':''}${m.roi.toFixed(2)}%</div>
                    <div class="label">ROI</div>
                    <div class="sub">от капитала $${(c.capital||100).toFixed(0)} · ${m.n} сделок</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value ${shCls}" data-j="sharpe">${m.sharpe.toFixed(3)}</div>
                    <div class="label">Коэф. Шарпа (на сделку)</div>
                    <div class="sub">&lt;0 убыток · 0.05-0.15 приемл · &gt;0.15 хорошо</div>
                </div></div>
            </div>
            `;
        })()}

        <!-- RECENT TRADES -->
        <div class="card">
            <h3>Последние сделки (${trades.length})</h3>
            ${trades.length===0 ? '<div class="dim" style="padding:16px;text-align:center">Пока пусто — ждём сигналов от модели</div>' : `
            <div style="max-height:360px;overflow-y:auto">
            <table>
                <tr><th>Время</th><th>M</th><th>Сторона</th><th>Цена</th><th>Шер.</th><th>P_model</th><th>d₂</th><th>σ·10⁻⁵</th><th>τ</th><th>Δ%</th><th>Edge</th><th>Margin</th><th>Исход</th><th>P&L</th></tr>
                ${trades.map(t => `<tr>
                    <td class="dim">${new Date(t.entered_at*1000).toLocaleTimeString('ru-RU')}</td>
                    <td><span class="badge" style="background:${t.paper?'rgba(255,167,38,0.2);color:#ffa726':'rgba(239,83,80,0.2);color:#ef5350'}">${t.paper?'P':'L'}</span></td>
                    <td><span class="badge ${t.side?.toLowerCase()}">${t.side}</span></td>
                    <td>$${t.price?.toFixed(3)}</td>
                    <td>${t.shares}</td>
                    <td class="green">${(t.p_model*100).toFixed(1)}%</td>
                    <td>${t.d2?.toFixed(2)}</td>
                    <td>${t.sigma ? (t.sigma*1e5).toFixed(2) : '—'}</td>
                    <td>${t.tau}с</td>
                    <td>${t.btc_delta_pct>0?'+':''}${t.btc_delta_pct?.toFixed(3)}%</td>
                    <td>${(t.edge*100).toFixed(1)}%</td>
                    <td>${(t.margin*100).toFixed(1)}%</td>
                    <td>${t.outcome?`<span class="badge ${t.outcome.toLowerCase()}">${t.outcome}</span>`:'—'}</td>
                    <td class="${t.pnl>0?'win':t.pnl<0?'loss':'dim'}">${t.pnl!=null?(t.pnl>0?'+':'')+'$'+t.pnl.toFixed(3):'—'}</td>
                </tr>`).join('')}
            </table>
            </div>`}
        </div>

        ${methodologyCard('joystick')}
    `;

    el.dataset.paperMode = String(c.paper_mode);
    el.dataset.enabled = String(c.enabled);
}

function updateJoystick(el, data) {
    const s = data.state || {};
    const c = data.config || {};

    // Full re-render on mode/enable change
    if (el.dataset.paperMode !== String(c.paper_mode) || el.dataset.enabled !== String(c.enabled)) {
        renderJoystick(el, data);
        return;
    }

    const setText = (sel, val) => { const e = el.querySelector(sel); if (e && e.textContent !== val) e.textContent = val; };

    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    setText('[data-j="last-action"]', `${s.last_action || 'idle'} · HB ${hbAge}с`);
    setText('[data-j="btc"]', s.current_btc ? '$' + s.current_btc.toFixed(0) : '—');
    const dUsd = (s.current_btc!=null && s.current_btc_open!=null) ? (s.current_btc - s.current_btc_open) : null;
    setText('[data-j="delta-usd"]', dUsd!=null ? ((dUsd>0?'+':'') + '$' + dUsd.toFixed(2)) : '—');
    setText('[data-j="delta-pct"]', s.current_delta_pct!=null ? (s.current_delta_pct>0?'+':'') + s.current_delta_pct.toFixed(4) + '%' : '—');
    setText('[data-j="sigma"]', 'σ=' + (s.sigma!=null ? (+s.sigma).toFixed(7) : '—'));
    setText('[data-j="sigma-ann"]', (s.sigma_annualized ? (s.sigma_annualized*100).toFixed(1) + '%' : '—') + ' годовых');
    setText('[data-j="d2"]', s.d2!=null ? (+s.d2).toFixed(2) : '—');

    const pmodEl = el.querySelector('[data-j="pmodel"]');
    if (pmodEl) {
        pmodEl.textContent = s.p_model!=null ? (s.p_model*100).toFixed(1)+'%' : '—';
        pmodEl.className = 'value ' + (s.p_model>=c.p_threshold?'green':'');
    }
    setText('[data-j="edge"]', 'edge: ' + (s.edge!=null ? ((s.edge>0?'+':'')+(s.edge*100).toFixed(1)+'%') : '—'));
    setText('[data-j="tau"]', (s.time_left||0) + 'с');
    const sw = el.querySelector('[data-j="insnipe"]');
    if (sw) sw.innerHTML = s.in_sniper_window ? '<span class="green">В окне входа</span>' : 'вне окна';

    // Binary option prices
    setText('[data-j="up-mid"]', s.current_up_mid ? '$' + s.current_up_mid.toFixed(3) : '—');
    setText('[data-j="up-margin"]', s.current_up_mid ? ('маржа ' + ((1-s.current_up_mid)*100).toFixed(1) + '%') : '—');
    setText('[data-j="down-mid"]', s.current_down_mid ? '$' + s.current_down_mid.toFixed(3) : '—');
    setText('[data-j="down-margin"]', s.current_down_mid ? ('маржа ' + ((1-s.current_down_mid)*100).toFixed(1) + '%') : '—');

    // Entry suggestion
    const entryEl = el.querySelector('[data-j="entry-side"]');
    const reasonEl = el.querySelector('[data-j="entry-reason"]');
    if (entryEl) {
        if (s.p_model == null || s.p_model < c.p_threshold) {
            entryEl.innerHTML = '<span class="dim">нет сигнала</span>';
        } else {
            const side = (s.current_up_mid||0) > (s.current_down_mid||0) ? 'UP' : 'DOWN';
            const price = side === 'UP' ? s.current_up_mid : s.current_down_mid;
            const color = side === 'UP' ? '#4caf50' : '#ef5350';
            entryEl.innerHTML = `<span style="color:${color}">${side}</span> @ $${price?price.toFixed(3):'—'}`;
        }
    }
    if (reasonEl) {
        let reason;
        if (s.p_model == null) reason = 'σ не готов';
        else if (s.p_model < c.p_threshold) reason = `P<${(c.p_threshold*100).toFixed(0)}%`;
        else if (!s.in_sniper_window) reason = `ждём τ≤${c.sniper_window}с`;
        else reason = '<span class="green">готов к ставке</span>';
        reasonEl.innerHTML = reason;
    }

    setText('[data-j="bank"]', '$' + (s.bank||0).toFixed(2));
    const pt = el.querySelector('[data-j="pnl-today"]');
    if (pt) {
        const v = s.pnl_today||0;
        pt.textContent = (v>0?'+':'') + '$' + v.toFixed(2);
        pt.className = 'value ' + (v>0?'green':v<0?'red':'');
    }
    setText('[data-j="trd-today"]', (s.trades_today||0) + ' / ' + (c.max_trades_per_day||50));
    const jwl = el.querySelector('[data-j="wl"]');
    if (jwl) jwl.innerHTML = `${s.wins||0}/${s.losses||0}<span class="dim" style="font-size:14px">/${s.skipped||0}</span>`;
    const jwlSub = el.querySelector('[data-j="wl-sub"]');
    if (jwlSub) {
        const total = (s.total_trades||0);
        const skipped = (s.skipped||0);
        const wr = total ? (s.wins/total*100).toFixed(1)+'% WR · ' : '';
        const signalRate = (total+skipped) ? (total/(total+skipped)*100).toFixed(0)+'% сигналов' : '—';
        jwlSub.textContent = wr + signalRate;
    }
    const pT = el.querySelector('[data-j="pnl-total"]');
    if (pT) {
        const v = s.total_pnl||0;
        pT.textContent = (v>0?'+':'') + '$' + v.toFixed(2);
        pT.className = 'value ' + (v>0?'green':v<0?'red':'');
    }

    // ROI / Sharpe for joystick
    const jm = calcRoiSharpe(data.recent_trades, c.capital || 100);
    const jRoi = el.querySelector('[data-j="roi"]');
    if (jRoi) {
        jRoi.textContent = (jm.roi>0?'+':'') + jm.roi.toFixed(2) + '%';
        jRoi.className = 'value ' + (jm.roi>0?'green':jm.roi<0?'red':'');
    }
    const jSh = el.querySelector('[data-j="sharpe"]');
    if (jSh) {
        jSh.textContent = jm.sharpe.toFixed(3);
        jSh.className = 'value ' + (jm.sharpe>0.15?'green':jm.sharpe>0.05?'yellow':jm.sharpe<0?'red':'');
    }
}

async function toggleJoystick() {
    await fetch('/api/joystick/toggle', {method:'POST'});
    setTimeout(loadJoystick, 200);
}

function toggleMinDeltaUnit() {
    const mode = document.getElementById('j-mindelta-mode').value;
    document.getElementById('j-mindelta-usd').style.display = mode==='usd' ? 'inline-block' : 'none';
    document.getElementById('j-mindelta-pct').style.display = mode==='pct' ? 'inline-block' : 'none';
}

async function saveJoystickConfig() {
    const cfg = {
        market_type: document.getElementById('j-market').value,
        p_threshold: +document.getElementById('j-pthresh').value,
        min_margin: +document.getElementById('j-margin').value,
        sniper_window: +document.getElementById('j-window').value,
        ewma_lambda: +document.getElementById('j-lambda').value,
        obi_weight: +document.getElementById('j-obi').value,
        order_type: document.getElementById('j-order').value,
        trade_size_mode: document.getElementById('j-sizemode').value,
        trade_size: +document.getElementById('j-shares').value,
        capital: +document.getElementById('j-capital').value,
        min_delta_mode: document.getElementById('j-mindelta-mode').value,
        min_delta_usd: +document.getElementById('j-mindelta-usd').value,
        min_delta_pct: +document.getElementById('j-mindelta-pct').value,
        max_loss_per_day: +document.getElementById('j-maxloss').value,
    };
    await fetch('/api/joystick/config', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify(cfg)
    });
}

async function joystickGoLive() {
    const password = prompt('⚠ JOYSTICK LIVE — реальные ордера. Введите пароль:');
    if (!password) return;
    const r = await fetch('/api/joystick/live', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify({password})
    });
    const d = await r.json();
    if (d.ok) alert('Joystick переключён в LIVE');
    else alert('Ошибка: ' + (d.error || 'wrong password'));
    setTimeout(loadJoystick, 200);
}

async function joystickGoPaper() {
    if (!confirm('Вернуть Joystick в PAPER?')) return;
    await fetch('/api/joystick/paper', {method:'POST'});
    setTimeout(loadJoystick, 200);
}

// ============================================================
// JOYSTICK LIVE — clone of Joystick but with real money wallet
// ============================================================
let joyLiveTimer = null;
let joyLiveInitialized = false;

async function loadJoystickLive() {
    const el = document.getElementById('panel-joystick-live');
    if (joyLiveTimer) { clearInterval(joyLiveTimer); joyLiveTimer = null; }
    joyLiveInitialized = false;
    el.innerHTML = '<div class="loading">Загрузка Joystick LIVE...</div>';

    const refresh = async () => {
        try {
            const d = await fetchJSON('/api/joystick_live/state?_t=' + Date.now());
            // Also fetch portfolio
            let portfolio = null;
            try { portfolio = await fetchJSON('/api/portfolio?_t=' + Date.now()); } catch(e) {}
            d.portfolio = portfolio;
            if (!joyLiveInitialized) {
                renderJoystickLive(el, d);
                joyLiveInitialized = true;
            } else {
                updateJoystickLive(el, d);
            }
        } catch(e) { console.error('joy_live refresh', e); }
    };
    await refresh();
    joyLiveTimer = setInterval(() => {
        if (document.querySelector('#panel-joystick-live.active')) refresh();
        else { clearInterval(joyLiveTimer); joyLiveTimer = null; }
    }, 2000);
}

function renderJoystickLive(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const trades = data.recent_trades || [];
    const portfolio = data.portfolio || {};
    const isPaper = c.paper_mode;
    const isEnabled = c.enabled;
    const modeColor = isPaper ? '#ffa726' : '#ef5350';
    const modeText = isPaper ? 'PAPER' : 'LIVE 💰';
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    const botAlive = hbAge < 5;

    const fmt = (v, d=3) => (v==null||isNaN(v))?'—':(+v).toFixed(d);
    const fmtPct = v => v==null?'—':(v*100).toFixed(1)+'%';
    const sigmaAnnPct = s.sigma_annualized ? (s.sigma_annualized * 100).toFixed(1) + '%' : '—';

    // Portfolio block
    const portHtml = `
        <div class="card highlight" style="border-color:#8b5cf6">
            <div style="display:flex;justify-content:space-between;align-items:center">
                <h3 style="color:#8b5cf6;margin:0">ПОРТФЕЛЬ POLYMARKET (реальный)</h3>
                <button onclick="refreshPortfolio()" style="background:#8b5cf6;color:#fff;border:none;padding:5px 12px;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600">Обновить баланс</button>
            </div>
            <div class="grid-4">
                <div class="stat-box">
                    <div class="value" style="color:#8b5cf6" data-jl="port-usdc">$${portfolio.usdc_balance != null ? portfolio.usdc_balance.toFixed(2) : '—'}</div>
                    <div class="label">USDC баланс</div>
                    <div class="sub" data-jl="port-addr">${portfolio.address || '—'}</div>
                </div>
                <div class="stat-box">
                    <div class="value" data-jl="port-value">$${portfolio.portfolio_value != null ? portfolio.portfolio_value.toFixed(2) : '—'}</div>
                    <div class="label">Стоимость позиций</div>
                </div>
                <div class="stat-box">
                    <div class="value" data-jl="port-total">$${portfolio.total != null ? portfolio.total.toFixed(2) : '—'}</div>
                    <div class="label">Общий капитал</div>
                </div>
                <div class="stat-box">
                    <div class="value" data-jl="port-pos">${portfolio.positions_count || 0}</div>
                    <div class="label">Открытых позиций</div>
                    <div class="sub">BTC: ${portfolio.btc_positions_count || 0}</div>
                </div>
            </div>
            ${portfolio.btc_positions && portfolio.btc_positions.length ? `
            <div style="margin-top:10px">
                <div class="dim" style="font-size:11px;margin-bottom:4px">BTC Up/Down позиции:</div>
                <table style="font-size:11px">
                    <tr><th>Рынок</th><th>Сторона</th><th>Шер.</th><th>Ср.цена</th><th>Текущая</th><th>Value</th><th>PnL</th></tr>
                    ${portfolio.btc_positions.map(p => `<tr>
                        <td>${p.title || '—'}</td>
                        <td><span class="badge ${p.outcome?.toLowerCase()}">${p.outcome}</span></td>
                        <td>${p.size?.toFixed(0) || '—'}</td>
                        <td>$${p.avgPrice?.toFixed(3) || '—'}</td>
                        <td>$${p.curPrice?.toFixed(3) || '—'}</td>
                        <td>$${p.currentValue?.toFixed(2) || '—'}</td>
                        <td class="${(p.cashPnl||0)>0?'green':(p.cashPnl||0)<0?'red':''}">${p.cashPnl!=null?((p.cashPnl>0?'+':'')+'$'+p.cashPnl.toFixed(2)):'—'}</td>
                    </tr>`).join('')}
                </table>
            </div>` : ''}
        </div>
    `;

    el.innerHTML = `
        <div class="card highlight" style="border-color:${isEnabled?'#4caf50':'#555'}">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
                <div>
                    <h3 style="margin:0;font-size:14px;color:#ef5350">⚠ JOYSTICK LIVE — реальные деньги на Polymarket</h3>
                    <div style="font-size:22px;font-weight:700;margin-top:4px">
                        ${botAlive ? `<span class="${isEnabled?'green':'dim'}">${isEnabled?'● АКТИВЕН':'○ ВЫКЛЮЧЕН'}</span>` : '<span class="red">● НЕ ОТВЕЧАЕТ</span>'}
                        <span class="badge" style="background:${modeColor}20;color:${modeColor};margin-left:8px;font-size:12px;padding:4px 10px">${modeText}</span>
                    </div>
                    <div class="dim" style="font-size:11px;margin-top:4px" data-jl="last-action">${s.last_action || 'idle'} · HB ${hbAge}с</div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                    <button onclick="toggleJoystickLive()" style="background:${isEnabled?'#ef5350':'#4caf50'};color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">
                        ${isEnabled ? '⏸ СТОП' : '▶ СТАРТ'}
                    </button>
                    ${isPaper
                        ? '<button onclick="joystickLiveGoLive()" style="background:#ef5350;color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">⚠ GO LIVE</button>'
                        : '<button onclick="joystickLiveGoPaper()" style="background:#ffa726;color:#0a0a0f;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">↩ PAPER</button>'
                    }
                </div>
            </div>
        </div>

        ${portHtml}

        <div class="card">
            <h3>Параметры модели</h3>
            <div class="controls">
                <label>Рынок: <select id="jl-market" onchange="saveJoystickLiveConfig()">
                    <option value="5m" ${c.market_type==='5m'?'selected':''}>5М</option>
                </select></label>
                <label>P threshold: <input id="jl-pthresh" type="number" step="0.01" min="0.5" max="0.99" value="${c.p_threshold||0.9}" style="width:70px" onchange="saveJoystickLiveConfig()"></label>
                <label>Min margin: <input id="jl-margin" type="number" step="0.005" min="0" max="0.5" value="${c.min_margin||0.03}" style="width:70px" onchange="saveJoystickLiveConfig()"></label>
                <label>Window, с: <input id="jl-window" type="number" step="5" min="5" max="120" value="${c.sniper_window||30}" style="width:70px" onchange="saveJoystickLiveConfig()"></label>
                <label>λ EWMA: <input id="jl-lambda" type="number" step="0.01" min="0.8" max="0.99" value="${c.ewma_lambda||0.94}" style="width:70px" onchange="saveJoystickLiveConfig()"></label>
            </div>
            <div class="controls">
                <label>Ордер: <select id="jl-order" onchange="saveJoystickLiveConfig()">
                    <option value="maker" ${c.order_type==='maker'?'selected':''}>Maker (0%)</option>
                    <option value="taker" ${c.order_type==='taker'?'selected':''}>Taker (~1.8%)</option>
                </select></label>
                <label>Size: <select id="jl-sizemode" onchange="saveJoystickLiveConfig()">
                    <option value="fixed" ${c.trade_size_mode==='fixed'?'selected':''}>Фикс</option>
                    <option value="half_kelly" ${c.trade_size_mode==='half_kelly'?'selected':''}>Half-Kelly</option>
                    <option value="quarter_kelly" ${c.trade_size_mode==='quarter_kelly'?'selected':''}>Quarter-Kelly</option>
                    <option value="third_kelly" ${c.trade_size_mode==='third_kelly'?'selected':''}>1/3 Kelly</option>
                    <option value="two_third_kelly" ${c.trade_size_mode==='two_third_kelly'?'selected':''}>2/3 Kelly</option>
                    <option value="full_kelly" ${c.trade_size_mode==='full_kelly'?'selected':''}>Full Kelly</option>
                </select></label>
                <label>Шеров: <input id="jl-shares" type="number" min="1" max="1000" value="${c.trade_size||5}" style="width:70px" onchange="saveJoystickLiveConfig()"></label>
                <label>Капитал: $<input id="jl-capital" type="number" min="10" max="10000" value="${c.capital||100}" style="width:80px" onchange="saveJoystickLiveConfig()"></label>
                <label>Min Δ:
                    <select id="jl-mindelta-mode" onchange="saveJoystickLiveConfig(); toggleJlMinDeltaUnit()">
                        <option value="usd" ${c.min_delta_mode==='usd'?'selected':''}>USD</option>
                        <option value="pct" ${c.min_delta_mode==='pct'?'selected':''}>%</option>
                    </select>
                    <input id="jl-mindelta-usd" type="number" step="0.5" min="0" max="5000" value="${c.min_delta_usd||5}" style="width:70px;display:${c.min_delta_mode==='pct'?'none':'inline-block'}" onchange="saveJoystickLiveConfig()">
                    <input id="jl-mindelta-pct" type="number" step="0.005" min="0" max="5" value="${c.min_delta_pct||0.01}" style="width:70px;display:${c.min_delta_mode==='pct'?'inline-block':'none'}" onchange="saveJoystickLiveConfig()">
                </label>
                <label>Max loss/день: $<input id="jl-maxloss" type="number" min="1" max="10000" value="${c.max_loss_per_day||20}" style="width:80px" onchange="saveJoystickLiveConfig()"></label>
                <label>Max сделок/день: <input id="jl-maxtrades" type="number" min="1" max="10000" value="${c.max_trades_per_day||5000}" style="width:80px" onchange="saveJoystickLiveConfig()"></label>
            </div>
        </div>

        <div class="grid-6">
            <div class="card"><div class="stat-box">
                <div class="value" data-jl="btc" style="font-size:20px">$${s.current_btc?s.current_btc.toFixed(0):'—'}</div>
                <div class="label">BTC</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" data-jl="delta-usd" style="font-size:18px">${s.current_btc!=null&&s.current_btc_open!=null?((s.current_btc-s.current_btc_open)>0?'+':'')+'$'+(s.current_btc-s.current_btc_open).toFixed(2):'—'}</div>
                <div class="label">Δ от target</div>
                <div class="sub" data-jl="delta-pct">${s.current_delta_pct!=null?(s.current_delta_pct>0?'+':'')+s.current_delta_pct.toFixed(4)+'%':'—'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value yellow" data-jl="sigma" style="font-size:16px">σ=${fmt(s.sigma, 7)}</div>
                <div class="label">per-sec vol</div>
                <div class="sub" data-jl="sigma-ann">${sigmaAnnPct} годовых</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value blue" data-jl="d2" style="font-size:20px">${fmt(s.d2, 2)}</div>
                <div class="label">d₂</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${s.p_model>=c.p_threshold?'green':''}" data-jl="pmodel" style="font-size:20px">${fmtPct(s.p_model)}</div>
                <div class="label">P_model</div>
                <div class="sub" data-jl="edge">edge: ${s.edge!=null?((s.edge>0?'+':'')+(s.edge*100).toFixed(1)+'%'):'—'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value blue" data-jl="tau" style="font-size:20px">${s.time_left||0}с</div>
                <div class="label">τ осталось</div>
                <div class="sub" data-jl="insnipe">${s.in_sniper_window?'<span class="green">В окне входа</span>':'вне окна'}</div>
            </div></div>
        </div>

        <div class="grid-3">
            <div class="card" style="border-color:rgba(76,175,80,0.3)">
                <div class="stat-box">
                    <div class="value green" data-jl="up-mid" style="font-size:28px">${s.current_up_mid?'$'+s.current_up_mid.toFixed(3):'—'}</div>
                    <div class="label">UP токен</div>
                    <div class="sub" data-jl="up-margin">${s.current_up_mid?('маржа '+((1-s.current_up_mid)*100).toFixed(1)+'%'):'—'}</div>
                </div>
            </div>
            <div class="card" style="border-color:rgba(239,83,80,0.3)">
                <div class="stat-box">
                    <div class="value red" data-jl="down-mid" style="font-size:28px">${s.current_down_mid?'$'+s.current_down_mid.toFixed(3):'—'}</div>
                    <div class="label">DOWN токен</div>
                    <div class="sub" data-jl="down-margin">${s.current_down_mid?('маржа '+((1-s.current_down_mid)*100).toFixed(1)+'%'):'—'}</div>
                </div>
            </div>
            <div class="card">
                <div class="stat-box">
                    <div class="value" data-jl="entry-side" style="font-size:18px">${(() => {
                        if (s.p_model == null || s.p_model < c.p_threshold) return '<span class="dim">нет сигнала</span>';
                        const side = (s.current_up_mid||0) > (s.current_down_mid||0) ? 'UP' : 'DOWN';
                        const price = side === 'UP' ? s.current_up_mid : s.current_down_mid;
                        const color = side === 'UP' ? '#4caf50' : '#ef5350';
                        return `<span style="color:${color}">${side}</span> @ $${price?price.toFixed(3):'—'}`;
                    })()}</div>
                    <div class="label">Целевой вход</div>
                    <div class="sub" data-jl="entry-reason"></div>
                </div>
            </div>
        </div>

        <div class="grid-4">
            <div class="card"><div class="stat-box">
                <div class="value" style="color:${modeColor}" data-jl="bank">$${(s.bank||0).toFixed(2)}</div>
                <div class="label">Банк бота</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.pnl_today||0)>0?'green':(s.pnl_today||0)<0?'red':''}" data-jl="pnl-today">${(s.pnl_today||0)>0?'+':''}$${(s.pnl_today||0).toFixed(2)}</div>
                <div class="label">P&L сегодня</div>
                <div class="sub">${s.trades_today||0} / ${c.max_trades_per_day||5000}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" data-jl="wl">${s.wins||0}/${s.losses||0}<span class="dim" style="font-size:14px">/${s.skipped||0}</span></div>
                <div class="label">W / L / Skip</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.total_pnl||0)>0?'green':(s.total_pnl||0)<0?'red':''}" data-jl="pnl-total">${(s.total_pnl||0)>0?'+':''}$${(s.total_pnl||0).toFixed(2)}</div>
                <div class="label">P&L всего</div>
                <div class="sub">${s.total_trades||0} сделок</div>
            </div></div>
        </div>

        <div class="card">
            <h3>Последние сделки (${trades.length})</h3>
            ${trades.length === 0 ? '<div class="dim" style="padding:16px;text-align:center">Пока нет сделок</div>' : `
            <div style="max-height:360px;overflow-y:auto">
            <table>
                <tr><th>Время</th><th>M</th><th>Сторона</th><th>Цена</th><th>Шер.</th><th>P_model</th><th>Исход</th><th>P&L</th></tr>
                ${trades.map(t => `<tr>
                    <td class="dim">${new Date(t.entered_at*1000).toLocaleTimeString('ru-RU')}</td>
                    <td><span class="badge" style="background:${t.paper?'rgba(255,167,38,0.2);color:#ffa726':'rgba(239,83,80,0.2);color:#ef5350'}">${t.paper?'P':'L'}</span></td>
                    <td><span class="badge ${t.side?.toLowerCase()}">${t.side}</span></td>
                    <td>$${t.price?.toFixed(3)}</td>
                    <td>${t.shares}</td>
                    <td class="green">${(t.p_model*100).toFixed(1)}%</td>
                    <td>${t.outcome?`<span class="badge ${t.outcome.toLowerCase()}">${t.outcome}</span>`:'—'}</td>
                    <td class="${t.pnl>0?'win':t.pnl<0?'loss':'dim'}">${t.pnl!=null?(t.pnl>0?'+':'')+'$'+t.pnl.toFixed(3):'—'}</td>
                </tr>`).join('')}
            </table>
            </div>`}
        </div>
    `;

    el.dataset.paperMode = String(c.paper_mode);
    el.dataset.enabled = String(c.enabled);
}

function updateJoystickLive(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const portfolio = data.portfolio || {};

    if (el.dataset.paperMode !== String(c.paper_mode) || el.dataset.enabled !== String(c.enabled)) {
        renderJoystickLive(el, data);
        return;
    }

    const setText = (sel, val) => { const e = el.querySelector(sel); if (e && e.textContent !== val) e.textContent = val; };
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    setText('[data-jl="last-action"]', `${s.last_action || 'idle'} · HB ${hbAge}с`);
    setText('[data-jl="btc"]', s.current_btc ? '$' + s.current_btc.toFixed(0) : '—');
    const dUsd = (s.current_btc!=null && s.current_btc_open!=null) ? (s.current_btc - s.current_btc_open) : null;
    setText('[data-jl="delta-usd"]', dUsd!=null ? ((dUsd>0?'+':'') + '$' + dUsd.toFixed(2)) : '—');
    setText('[data-jl="delta-pct"]', s.current_delta_pct!=null ? (s.current_delta_pct>0?'+':'') + s.current_delta_pct.toFixed(4) + '%' : '—');
    setText('[data-jl="sigma"]', 'σ=' + (s.sigma!=null ? (+s.sigma).toFixed(7) : '—'));
    setText('[data-jl="sigma-ann"]', (s.sigma_annualized ? (s.sigma_annualized*100).toFixed(1) + '%' : '—') + ' годовых');
    setText('[data-jl="d2"]', s.d2!=null ? (+s.d2).toFixed(2) : '—');
    const pmodEl = el.querySelector('[data-jl="pmodel"]');
    if (pmodEl) {
        pmodEl.textContent = s.p_model!=null ? (s.p_model*100).toFixed(1)+'%' : '—';
        pmodEl.className = 'value ' + (s.p_model>=c.p_threshold?'green':'');
    }
    setText('[data-jl="edge"]', 'edge: ' + (s.edge!=null ? ((s.edge>0?'+':'')+(s.edge*100).toFixed(1)+'%') : '—'));
    setText('[data-jl="tau"]', (s.time_left||0) + 'с');
    setText('[data-jl="up-mid"]', s.current_up_mid ? '$' + s.current_up_mid.toFixed(3) : '—');
    setText('[data-jl="down-mid"]', s.current_down_mid ? '$' + s.current_down_mid.toFixed(3) : '—');
    setText('[data-jl="bank"]', '$' + (s.bank||0).toFixed(2));

    // Portfolio
    setText('[data-jl="port-usdc"]', portfolio.usdc_balance != null ? '$' + portfolio.usdc_balance.toFixed(2) : '—');
    setText('[data-jl="port-value"]', portfolio.portfolio_value != null ? '$' + portfolio.portfolio_value.toFixed(2) : '—');
    setText('[data-jl="port-total"]', portfolio.total != null ? '$' + portfolio.total.toFixed(2) : '—');
    setText('[data-jl="port-pos"]', String(portfolio.positions_count || 0));
}

async function toggleJoystickLive() {
    await fetch('/api/joystick_live/toggle', {method:'POST'});
    setTimeout(loadJoystickLive, 200);
}

function toggleJlMinDeltaUnit() {
    const mode = document.getElementById('jl-mindelta-mode').value;
    document.getElementById('jl-mindelta-usd').style.display = mode==='usd' ? 'inline-block' : 'none';
    document.getElementById('jl-mindelta-pct').style.display = mode==='pct' ? 'inline-block' : 'none';
}

async function saveJoystickLiveConfig() {
    const cfg = {
        market_type: document.getElementById('jl-market').value,
        p_threshold: +document.getElementById('jl-pthresh').value,
        min_margin: +document.getElementById('jl-margin').value,
        sniper_window: +document.getElementById('jl-window').value,
        ewma_lambda: +document.getElementById('jl-lambda').value,
        order_type: document.getElementById('jl-order').value,
        trade_size_mode: document.getElementById('jl-sizemode').value,
        trade_size: +document.getElementById('jl-shares').value,
        capital: +document.getElementById('jl-capital').value,
        min_delta_mode: document.getElementById('jl-mindelta-mode').value,
        min_delta_usd: +document.getElementById('jl-mindelta-usd').value,
        min_delta_pct: +document.getElementById('jl-mindelta-pct').value,
        max_loss_per_day: +document.getElementById('jl-maxloss').value,
        max_trades_per_day: +document.getElementById('jl-maxtrades').value,
    };
    await fetch('/api/joystick_live/config', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(cfg)});
}

async function refreshPortfolio() {
    try {
        const d = await fetchJSON('/api/portfolio?force=1&_t=' + Date.now());
        alert('Баланс обновлён: USDC $' + (d.usdc_balance != null ? d.usdc_balance.toFixed(2) : '?') + ' | Позиции $' + (d.portfolio_value != null ? d.portfolio_value.toFixed(2) : '?') + ' | Всего $' + (d.total != null ? d.total.toFixed(2) : '?'));
        // Reload current page
        const active = document.querySelector('.nav-item.active');
        if (active) active.click();
    } catch(e) {
        alert('Ошибка обновления: ' + e.message);
    }
}

async function joystickLiveGoLive() {
    const password = prompt('⚠⚠⚠ РЕАЛЬНЫЕ ДЕНЬГИ на Polymarket! Пароль:');
    if (!password) return;
    const r = await fetch('/api/joystick_live/live', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({password})});
    const d = await r.json();
    if (d.ok) alert('Joystick LIVE переключён в LIVE режим!');
    else alert('Ошибка: ' + (d.error || 'wrong password'));
    setTimeout(loadJoystickLive, 200);
}

async function joystickLiveGoPaper() {
    if (!confirm('Вернуть в PAPER?')) return;
    await fetch('/api/joystick_live/paper', {method:'POST'});
    setTimeout(loadJoystickLive, 200);
}

// ============================================================
// SCALPER BOT — maker-only scalper
// ============================================================
let scalpTimer = null;
let scalpInitialized = false;

async function loadScalper() {
    const el = document.getElementById('panel-scalper');
    if (scalpTimer) { clearInterval(scalpTimer); scalpTimer = null; }
    scalpInitialized = false;
    el.innerHTML = '<div class="loading">Загрузка Scalper...</div>';

    const refresh = async () => {
        try {
            const d = await fetchJSON('/api/scalper/state?_t=' + Date.now());
            if (!scalpInitialized) {
                renderScalper(el, d);
                scalpInitialized = true;
            } else {
                updateScalper(el, d);
            }
        } catch(e) { console.error('scalp refresh', e); }
    };
    await refresh();
    scalpTimer = setInterval(() => {
        if (document.querySelector('#panel-scalper.active')) refresh();
        else { clearInterval(scalpTimer); scalpTimer = null; }
    }, 1000);
}

function renderScalper(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const trades = data.recent_trades || [];
    const isPaper = c.paper_mode;
    const isEnabled = c.enabled;
    const modeColor = isPaper ? '#ffa726' : '#ef5350';
    const modeText = isPaper ? 'PAPER' : 'LIVE';
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    const botAlive = hbAge < 5;
    const fmtPct = v => v==null?'—':(v*100).toFixed(1)+'%';
    const sigmaAnnPct = s.sigma_annualized ? (s.sigma_annualized * 100).toFixed(1) + '%' : '—';

    const posHtml = s.position_side ? `
        <div class="card highlight" style="border-color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">
            <h3 style="color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">ОТКРЫТАЯ ПОЗИЦИЯ</h3>
            <div class="grid-6">
                <div class="stat-box"><div class="value" style="font-size:18px;color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">${s.position_side}</div><div class="label">Сторона</div></div>
                <div class="stat-box"><div class="value" style="font-size:18px">$${s.position_entry_price?.toFixed(3)}</div><div class="label">Вход</div></div>
                <div class="stat-box"><div class="value" style="font-size:18px">$${s.position_current_mid?.toFixed(3)||'—'}</div><div class="label">Текущая</div></div>
                <div class="stat-box"><div class="value ${(s.position_unrealized_pct||0)>0?'green':(s.position_unrealized_pct||0)<0?'red':''}" style="font-size:18px">${s.position_unrealized_pct!=null?((s.position_unrealized_pct>0?'+':'')+(s.position_unrealized_pct*100).toFixed(1)+'%'):'—'}</div><div class="label">Unrealized</div></div>
                <div class="stat-box"><div class="value" style="font-size:18px">${s.position_qty}</div><div class="label">Шеров</div></div>
                <div class="stat-box"><div class="value" style="font-size:14px;color:#888">T+${(s.session_elapsed||0) - (s.position_entry_tick||0)}с</div><div class="label">В позиции</div></div>
            </div>
        </div>
    ` : '';

    el.innerHTML = `
        <div class="card highlight" style="border-color:${isEnabled?'#4caf50':'#555'}">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
                <div>
                    <h3 style="margin:0;font-size:14px">SCALPER (Joystick v2 — maker-only)</h3>
                    <div style="font-size:22px;font-weight:700;margin-top:4px">
                        ${botAlive ? `<span class="${isEnabled?'green':'dim'}">${isEnabled?'● АКТИВЕН':'○ ВЫКЛЮЧЕН'}</span>` : '<span class="red">● НЕ ОТВЕЧАЕТ</span>'}
                        <span class="badge" style="background:${modeColor}20;color:${modeColor};margin-left:8px;font-size:11px;padding:3px 8px">${modeText}</span>
                        <span class="dim" style="font-size:12px;margin-left:8px" data-sc="vol-regime">${s.vol_regime==='OK'?'':s.vol_regime||''}</span>
                    </div>
                    <div class="dim" style="font-size:11px;margin-top:4px" data-sc="last-action">${s.last_action || 'idle'} · HB ${hbAge}с</div>
                </div>
                <div style="display:flex;gap:8px;flex-wrap:wrap">
                    <button onclick="toggleScalper()" style="background:${isEnabled?'#ef5350':'#4caf50'};color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">
                        ${isEnabled ? '⏸ СТОП' : '▶ СТАРТ'}
                    </button>
                    ${isPaper
                        ? '<button onclick="scalperGoLive()" style="background:#ef5350;color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">⚠ GO LIVE</button>'
                        : '<button onclick="scalperGoPaper()" style="background:#ffa726;color:#0a0a0f;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">↩ PAPER</button>'
                    }
                </div>
            </div>
        </div>

        <div class="card">
            <h3>Параметры скальпера</h3>
            <div class="controls">
                <label>Рынок: <select id="sc-market" onchange="saveScalperConfig()">
                    <option value="5m" ${c.market_type==='5m'?'selected':''}>5М</option>
                    <option value="15m" ${c.market_type==='15m'?'selected':''}>15М</option>
                </select></label>
                <label>Entry edge: <input id="sc-edge" type="number" step="0.01" min="0" max="0.5" value="${c.entry_edge||0.05}" style="width:70px" onchange="saveScalperConfig()"></label>
                <label>P entry: <input id="sc-pentry" type="number" step="0.01" min="0.5" max="0.95" value="${c.p_entry||0.7}" style="width:70px" onchange="saveScalperConfig()"></label>
                <label>Take profit: <input id="sc-tp" type="number" step="0.005" min="0.005" max="0.2" value="${c.exit_profit||0.03}" style="width:70px" onchange="saveScalperConfig()"></label>
                <label>Stop loss: <input id="sc-sl" type="number" step="0.01" min="-0.5" max="0" value="${c.stop_loss||-0.08}" style="width:70px" onchange="saveScalperConfig()"></label>
                <label>P exit: <input id="sc-pexit" type="number" step="0.01" min="0.2" max="0.5" value="${c.p_exit||0.4}" style="width:70px" onchange="saveScalperConfig()"></label>
            </div>
            <div class="controls">
                <label>Bid offset: <input id="sc-bido" type="number" step="0.01" min="0" max="0.1" value="${c.bid_offset||0.01}" style="width:70px" onchange="saveScalperConfig()"></label>
                <label>Ask offset: <input id="sc-asko" type="number" step="0.01" min="0" max="0.1" value="${c.ask_offset||0.01}" style="width:70px" onchange="saveScalperConfig()"></label>
                <label>Start after: <input id="sc-start" type="number" step="5" min="0" max="200" value="${c.start_after||30}" style="width:70px" onchange="saveScalperConfig()">с</label>
                <label>Stop before: <input id="sc-stop" type="number" step="1" min="1" max="60" value="${c.stop_before||5}" style="width:70px" onchange="saveScalperConfig()">с</label>
                <label>Cooldown: <input id="sc-cd" type="number" step="1" min="1" max="120" value="${c.cooldown||10}" style="width:70px" onchange="saveScalperConfig()">с</label>
                <label>Max/сессия: <input id="sc-maxt" type="number" step="1" min="1" max="50" value="${c.max_trades_per_session||6}" style="width:70px" onchange="saveScalperConfig()"></label>
            </div>
            <div class="controls">
                <label>λ EWMA: <input id="sc-lambda" type="number" step="0.01" min="0.8" max="0.99" value="${c.ewma_lambda||0.94}" style="width:70px" onchange="saveScalperConfig()"></label>
                <label>Шеров: <input id="sc-shares" type="number" min="1" max="1000" value="${c.trade_size||5}" style="width:70px" onchange="saveScalperConfig()"></label>
                <label>Капитал: $<input id="sc-cap" type="number" min="10" max="10000" value="${c.capital||100}" style="width:80px" onchange="saveScalperConfig()"></label>
                <label>Max loss/день: $<input id="sc-maxloss" type="number" min="1" max="10000" value="${c.max_loss_per_day||20}" style="width:80px" onchange="saveScalperConfig()"></label>
                <label>Max сделок/день: <input id="sc-maxtrd" type="number" min="10" max="1000" value="${c.max_trades_per_day||200}" style="width:80px" onchange="saveScalperConfig()"></label>
            </div>
        </div>

        ${posHtml}

        <div class="grid-6">
            <div class="card"><div class="stat-box">
                <div class="value" data-sc="btc" style="font-size:20px">$${s.current_btc?s.current_btc.toFixed(0):'—'}</div>
                <div class="label">BTC</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value yellow" data-sc="sigma-ann" style="font-size:16px">${sigmaAnnPct}</div>
                <div class="label">σ год.</div>
                <div class="sub" data-sc="dt">Δt=${s.dt||8}с</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.p_session||0.5)>0.55?'green':(s.p_session||0.5)<0.45?'red':''}" data-sc="psession" style="font-size:20px">${fmtPct(s.p_session)}</div>
                <div class="label">P_session</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.p_short||0.5)>0.55?'green':(s.p_short||0.5)<0.45?'red':''}" data-sc="pshort" style="font-size:20px">${fmtPct(s.p_short)}</div>
                <div class="label">P_short (Δt)</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value green" data-sc="up-mid" style="font-size:20px">${s.current_up_mid?'$'+s.current_up_mid.toFixed(3):'—'}</div>
                <div class="label">UP mid</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value red" data-sc="down-mid" style="font-size:20px">${s.current_down_mid?'$'+s.current_down_mid.toFixed(3):'—'}</div>
                <div class="label">DOWN mid</div>
            </div></div>
        </div>

        <div class="grid-6">
            <div class="card"><div class="stat-box">
                <div class="value blue" data-sc="session-elapsed" style="font-size:20px">${s.session_elapsed||0}с</div>
                <div class="label">Прошло</div>
                <div class="sub" data-sc="time-left">осталось ${s.time_left||0}с</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" data-sc="trades-session" style="font-size:20px">${s.trades_in_session||0}/${c.max_trades_per_session||6}</div>
                <div class="label">Сделок в сессии</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" style="color:${modeColor}" data-sc="bank">$${(s.bank||0).toFixed(2)}</div>
                <div class="label">Банк</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.pnl_today||0)>0?'green':(s.pnl_today||0)<0?'red':''}" data-sc="pnl-today">${(s.pnl_today||0)>0?'+':''}$${(s.pnl_today||0).toFixed(2)}</div>
                <div class="label">P&L сегодня</div>
                <div class="sub">${s.trades_today||0} / ${c.max_trades_per_day||200}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value" data-sc="wl">${s.wins||0}/${s.losses||0}</div>
                <div class="label">W / L</div>
                <div class="sub">${s.total_trades?((s.wins/s.total_trades*100).toFixed(1)+'% WR'):'—'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(s.total_pnl||0)>0?'green':(s.total_pnl||0)<0?'red':''}" data-sc="pnl-total">${(s.total_pnl||0)>0?'+':''}$${(s.total_pnl||0).toFixed(2)}</div>
                <div class="label">P&L всего</div>
                <div class="sub">${s.total_trades||0} round-trips</div>
            </div></div>
        </div>

        ${(() => {
            const m = calcRoiSharpe(trades, c.capital || 100);
            const roiCls = m.roi > 0 ? 'green' : m.roi < 0 ? 'red' : '';
            const shCls = m.sharpe > 0.15 ? 'green' : m.sharpe > 0.05 ? 'yellow' : m.sharpe < 0 ? 'red' : '';
            return `
            <div class="grid-2">
                <div class="card"><div class="stat-box">
                    <div class="value ${roiCls}" data-sc="roi">${m.roi>0?'+':''}${m.roi.toFixed(2)}%</div>
                    <div class="label">ROI</div>
                    <div class="sub">от капитала $${(c.capital||100).toFixed(0)} · ${m.n} round-trips</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value ${shCls}" data-sc="sharpe">${m.sharpe.toFixed(3)}</div>
                    <div class="label">Коэф. Шарпа (на сделку)</div>
                    <div class="sub">&lt;0 убыток · 0.05-0.15 приемл · &gt;0.15 хорошо</div>
                </div></div>
            </div>
            `;
        })()}

        <div class="card">
            <h3>Последние round-trips (${trades.length})</h3>
            ${trades.length===0 ? '<div class="dim" style="padding:16px;text-align:center">Пока пусто</div>' : `
            <div style="max-height:420px;overflow-y:auto">
            <table>
                <tr><th>Время</th><th>M</th><th>Сторона</th><th>Вход</th><th>Выход</th><th>Δ%</th><th>Шер.</th><th>P_sess</th><th>P_short</th><th>Edge</th><th>σ·10⁻⁵</th><th>Причина</th><th>P&L</th></tr>
                ${trades.map(t => `<tr>
                    <td class="dim">${new Date(t.entered_at*1000).toLocaleTimeString('ru-RU')}</td>
                    <td><span class="badge" style="background:${t.paper?'rgba(255,167,38,0.2);color:#ffa726':'rgba(239,83,80,0.2);color:#ef5350'}">${t.paper?'P':'L'}</span></td>
                    <td><span class="badge ${t.side?.toLowerCase()}">${t.side}</span></td>
                    <td>$${t.entry_price?.toFixed(3)}</td>
                    <td>${t.exit_price?('$'+t.exit_price.toFixed(3)):'—'}</td>
                    <td class="${(t.pnl_pct||0)>0?'green':(t.pnl_pct||0)<0?'red':''}">${t.pnl_pct!=null?((t.pnl_pct>0?'+':'')+(t.pnl_pct*100).toFixed(1)+'%'):'—'}</td>
                    <td>${t.shares}</td>
                    <td>${t.p_session_entry?(t.p_session_entry*100).toFixed(1)+'%':'—'}</td>
                    <td>${t.p_short_entry?(t.p_short_entry*100).toFixed(1)+'%':'—'}</td>
                    <td>${t.edge?(t.edge*100).toFixed(1)+'%':'—'}</td>
                    <td>${t.sigma?(t.sigma*1e5).toFixed(2):'—'}</td>
                    <td class="dim" style="font-size:10px">${t.exit_reason||t.status||'—'}</td>
                    <td class="${(t.pnl||0)>0?'win':(t.pnl||0)<0?'loss':'dim'}">${t.pnl!=null?((t.pnl>0?'+':'')+'$'+t.pnl.toFixed(3)):'—'}</td>
                </tr>`).join('')}
            </table>
            </div>`}
        </div>

        ${methodologyCard('scalper')}
    `;

    el.dataset.paperMode = String(c.paper_mode);
    el.dataset.enabled = String(c.enabled);
    el.dataset.hasPosition = s.position_side ? '1' : '0';
}

function updateScalper(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    // Full re-render if mode/enable/position change
    const hasPos = s.position_side ? '1' : '0';
    if (
        el.dataset.paperMode !== String(c.paper_mode)
        || el.dataset.enabled !== String(c.enabled)
        || el.dataset.hasPosition !== hasPos
    ) {
        renderScalper(el, data);
        return;
    }

    const setText = (sel, val) => { const e = el.querySelector(sel); if (e && e.textContent !== val) e.textContent = val; };
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;

    setText('[data-sc="last-action"]', `${s.last_action || 'idle'} · HB ${hbAge}с`);
    setText('[data-sc="btc"]', s.current_btc ? '$' + s.current_btc.toFixed(0) : '—');
    setText('[data-sc="sigma-ann"]', s.sigma_annualized ? (s.sigma_annualized * 100).toFixed(1) + '%' : '—');
    setText('[data-sc="dt"]', 'Δt=' + (s.dt || 8) + 'с');

    const ps = el.querySelector('[data-sc="psession"]');
    if (ps) {
        ps.textContent = s.p_session != null ? (s.p_session * 100).toFixed(1) + '%' : '—';
        ps.className = 'value ' + ((s.p_session || 0.5) > 0.55 ? 'green' : (s.p_session || 0.5) < 0.45 ? 'red' : '');
    }
    const psh = el.querySelector('[data-sc="pshort"]');
    if (psh) {
        psh.textContent = s.p_short != null ? (s.p_short * 100).toFixed(1) + '%' : '—';
        psh.className = 'value ' + ((s.p_short || 0.5) > 0.55 ? 'green' : (s.p_short || 0.5) < 0.45 ? 'red' : '');
    }
    setText('[data-sc="up-mid"]', s.current_up_mid ? '$' + s.current_up_mid.toFixed(3) : '—');
    setText('[data-sc="down-mid"]', s.current_down_mid ? '$' + s.current_down_mid.toFixed(3) : '—');
    setText('[data-sc="session-elapsed"]', (s.session_elapsed || 0) + 'с');
    setText('[data-sc="time-left"]', 'осталось ' + (s.time_left || 0) + 'с');
    setText('[data-sc="trades-session"]', (s.trades_in_session || 0) + '/' + (c.max_trades_per_session || 6));
    setText('[data-sc="bank"]', '$' + (s.bank || 0).toFixed(2));
    setText('[data-sc="vol-regime"]', s.vol_regime === 'OK' ? '' : (s.vol_regime || ''));

    const pt = el.querySelector('[data-sc="pnl-today"]');
    if (pt) {
        const v = s.pnl_today || 0;
        pt.textContent = (v > 0 ? '+' : '') + '$' + v.toFixed(2);
        pt.className = 'value ' + (v > 0 ? 'green' : v < 0 ? 'red' : '');
    }
    setText('[data-sc="wl"]', (s.wins || 0) + '/' + (s.losses || 0));
    const pT = el.querySelector('[data-sc="pnl-total"]');
    if (pT) {
        const v = s.total_pnl || 0;
        pT.textContent = (v > 0 ? '+' : '') + '$' + v.toFixed(2);
        pT.className = 'value ' + (v > 0 ? 'green' : v < 0 ? 'red' : '');
    }

    // ROI / Sharpe
    const m = calcRoiSharpe(data.recent_trades, c.capital || 100);
    const roiEl = el.querySelector('[data-sc="roi"]');
    if (roiEl) {
        roiEl.textContent = (m.roi > 0 ? '+' : '') + m.roi.toFixed(2) + '%';
        roiEl.className = 'value ' + (m.roi > 0 ? 'green' : m.roi < 0 ? 'red' : '');
    }
    const shEl = el.querySelector('[data-sc="sharpe"]');
    if (shEl) {
        shEl.textContent = m.sharpe.toFixed(3);
        shEl.className = 'value ' + (m.sharpe > 0.15 ? 'green' : m.sharpe > 0.05 ? 'yellow' : m.sharpe < 0 ? 'red' : '');
    }
}

async function toggleScalper() {
    await fetch('/api/scalper/toggle', {method:'POST'});
    setTimeout(loadScalper, 200);
}

async function saveScalperConfig() {
    const cfg = {
        market_type: document.getElementById('sc-market').value,
        entry_edge: +document.getElementById('sc-edge').value,
        p_entry: +document.getElementById('sc-pentry').value,
        exit_profit: +document.getElementById('sc-tp').value,
        stop_loss: +document.getElementById('sc-sl').value,
        p_exit: +document.getElementById('sc-pexit').value,
        bid_offset: +document.getElementById('sc-bido').value,
        ask_offset: +document.getElementById('sc-asko').value,
        start_after: +document.getElementById('sc-start').value,
        stop_before: +document.getElementById('sc-stop').value,
        cooldown: +document.getElementById('sc-cd').value,
        max_trades_per_session: +document.getElementById('sc-maxt').value,
        ewma_lambda: +document.getElementById('sc-lambda').value,
        trade_size: +document.getElementById('sc-shares').value,
        capital: +document.getElementById('sc-cap').value,
        max_loss_per_day: +document.getElementById('sc-maxloss').value,
        max_trades_per_day: +document.getElementById('sc-maxtrd').value,
    };
    await fetch('/api/scalper/config', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify(cfg)
    });
}

async function scalperGoLive() {
    if (!confirm('⚠ SCALPER LIVE — реальные maker-ордера на Polymarket. Продолжить?')) return;
    const r = await fetch('/api/scalper/live', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body: JSON.stringify({})
    });
    const d = await r.json();
    if (!d.ok) alert('Ошибка: ' + (d.error || ''));
    setTimeout(loadScalper, 200);
}

async function scalperGoPaper() {
    if (!confirm('Вернуть Scalper в PAPER?')) return;
    await fetch('/api/scalper/paper', {method:'POST'});
    setTimeout(loadScalper, 200);
}

// ============================================================
// SCALPER LIVE — clone of Scalper for real trading
// ============================================================
let scalpLiveTimer = null;
let scalpLiveInit = false;

async function loadScalperLive() {
    const el = document.getElementById('panel-scalper-live');
    if (scalpLiveTimer) { clearInterval(scalpLiveTimer); scalpLiveTimer = null; }
    scalpLiveInit = false;
    el.innerHTML = '<div class="loading">Загрузка Scalper LIVE...</div>';

    const refresh = async () => {
        try {
            const d = await fetchJSON('/api/scalper_live/state?_t=' + Date.now());
            let portfolio = null;
            try { portfolio = await fetchJSON('/api/portfolio?_t=' + Date.now()); } catch(e) {}
            d.portfolio = portfolio;
            if (!scalpLiveInit) {
                renderScalperLive(el, d);
                scalpLiveInit = true;
            } else {
                // Simple: full re-render for live bots (no flicker concern with 1s updates)
                renderScalperLive(el, d);
            }
        } catch(e) { console.error('scalp_live refresh', e); }
    };
    await refresh();
    scalpLiveTimer = setInterval(() => {
        if (document.querySelector('#panel-scalper-live.active')) refresh();
        else { clearInterval(scalpLiveTimer); scalpLiveTimer = null; }
    }, 500);
}

function renderScalperLive(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const trades = data.recent_trades || [];
    const portfolio = data.portfolio || {};
    const isPaper = c.paper_mode !== false;
    const isEnabled = !!c.enabled;
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    const botAlive = hbAge < 5;
    const fmtPct = v => v==null?'—':(v*100).toFixed(1)+'%';
    const fmt3 = v => v==null?'—':Number(v).toFixed(3);
    const fmt2 = v => v==null?'—':Number(v).toFixed(2);
    const fmtSigned = v => v==null?'—':(v>0?'+':'')+Number(v).toFixed(2);
    const fmtSignedPct = v => v==null?'—':(v>0?'+':'')+(v*100).toFixed(1)+'%';

    // ---- Filter checks (pure, mirrors bot logic) ----
    const P_s = s.p_session;
    const mz = s.momentum_z;
    const pmin = c.p_entry_min || 0.62;
    const ee = c.entry_edge || 0.04;
    const mxs = c.max_spread || 0.03;
    const mxhs = c.max_half_spread || 0.015;
    const pMinBand = c.price_min || 0.25;
    const pMaxBand = c.price_max || 0.75;
    const mzMin = c.momentum_z_min || 0.40;

    let target = null, ask = null, bid = null, spread = null, pModel = null;
    if (P_s != null) {
        if (P_s >= pmin)          { target='Up';   ask=s.current_up_ask;   bid=s.current_up_bid;   spread=s.current_spread_up;   pModel=P_s; }
        else if ((1-P_s) >= pmin) { target='Down'; ask=s.current_down_ask; bid=s.current_down_bid; spread=s.current_spread_down; pModel=1-P_s; }
    }
    const mid = (ask != null && bid != null) ? (ask+bid)/2 : null;
    const halfSpread = (ask != null && mid != null) ? (ask-mid) : null;
    const edge = (pModel != null && ask != null) ? (pModel-ask) : null;

    const F = [
        { key: 'side',  label: `Сторона: P_session ≥ ${pmin.toFixed(2)}`,
          ok: target!=null, val: P_s==null?'—':`P=${P_s.toFixed(3)} → ${target||'нейтраль'}` },
        { key: 'spread', label: `Spread ≤ ${mxs.toFixed(3)}`,
          ok: spread!=null && spread<=mxs, val: spread==null?'—':spread.toFixed(4) },
        { key: 'half',  label: `Half-spread ≤ ${mxhs.toFixed(3)}`,
          ok: halfSpread!=null && halfSpread<=mxhs, val: halfSpread==null?'—':halfSpread.toFixed(4) },
        { key: 'band',  label: `Ask в [${pMinBand}; ${pMaxBand}]`,
          ok: ask!=null && ask>=pMinBand && ask<=pMaxBand, val: ask==null?'—':ask.toFixed(3) },
        { key: 'edge',  label: `Edge ≥ ${ee.toFixed(3)} (после taker-cost)`,
          ok: edge!=null && edge>=ee, val: edge==null?'—':(edge>0?'+':'')+edge.toFixed(3) },
        { key: 'mom',   label: `|momentum_z| ≥ ${mzMin.toFixed(2)} в сторону`,
          ok: mz!=null && target && ((target==='Up' && mz>=mzMin) || (target==='Down' && mz<=-mzMin)),
          val: mz==null?'—':(mz>0?'+':'')+mz.toFixed(2) },
    ];
    const allOk = F.every(f=>f.ok);

    // ---- Blocks ----
    const statusDot = !botAlive ? '<span style="color:var(--down)">● не отвечает</span>'
                    : isEnabled ? '<span style="color:var(--up)">● работает</span>'
                                : '<span class="dim">○ остановлен</span>';

    const modeBadge = isPaper
        ? '<span class="cl-chip cl-chip-paper">PAPER</span>'
        : '<span class="cl-chip cl-chip-live">LIVE · реальные деньги</span>';

    const pendingHtml = s.pending_order_id ? `
        <div class="cl-card cl-pending">
            <div class="cl-card-title">⏳ В полёте</div>
            <div class="cl-grid-3">
                <div><div class="cl-k">Намерение</div><div class="cl-v">${s.pending_intent||'—'}</div></div>
                <div><div class="cl-k">Сторона</div><div class="cl-v">${s.pending_side||'—'} @ $${fmt3(s.pending_price)}</div></div>
                <div><div class="cl-k">Размер</div><div class="cl-v">${s.pending_shares||'—'} shares</div></div>
            </div>
            <div class="cl-pending-id dim">${s.pending_order_id}</div>
        </div>` : '';

    const posHtml = s.position_side ? `
        <div class="cl-card ${s.position_side==='Up'?'cl-pos-up':'cl-pos-down'}">
            <div class="cl-card-title">Позиция открыта · ${s.position_side}</div>
            <div class="cl-grid-4">
                <div><div class="cl-k">Fill price</div><div class="cl-v">$${fmt3(s.position_fill_price)}</div></div>
                <div><div class="cl-k">Размер</div><div class="cl-v">${s.position_qty||0} shares</div></div>
                <div><div class="cl-k">Текущий bid</div><div class="cl-v">$${fmt3(s.position_current_bid)}</div></div>
                <div><div class="cl-k">Unrealized</div><div class="cl-v ${(s.position_unrealized_pct||0)>0?'cl-up':'cl-down'}">${fmtSignedPct(s.position_unrealized_pct)}</div></div>
            </div>
        </div>` : '';

    // Orderbook card
    const upSpreadBps  = s.current_spread_up   != null ? (s.current_spread_up*100).toFixed(2)   : '—';
    const dnSpreadBps  = s.current_spread_down != null ? (s.current_spread_down*100).toFixed(2) : '—';
    const bookHtml = `
        <div class="cl-card">
            <div class="cl-card-title">Orderbook</div>
            <table class="cl-book">
                <thead><tr><th></th><th>Bid</th><th>Mid</th><th>Ask</th><th>Spread</th></tr></thead>
                <tbody>
                  <tr><td class="cl-up">Up</td><td>$${fmt3(s.current_up_bid)}</td><td>$${fmt3(s.current_up_mid)}</td><td>$${fmt3(s.current_up_ask)}</td><td>${upSpreadBps}¢</td></tr>
                  <tr><td class="cl-down">Down</td><td>$${fmt3(s.current_down_bid)}</td><td>$${fmt3(s.current_down_mid)}</td><td>$${fmt3(s.current_down_ask)}</td><td>${dnSpreadBps}¢</td></tr>
                </tbody>
            </table>
        </div>`;

    // Filters card
    const filtersHtml = `
        <div class="cl-card ${allOk?'cl-ready':''}">
            <div class="cl-card-title">Фильтры входа ${allOk?'<span class="cl-ok-pill">готово</span>':''}</div>
            <div class="cl-filters">
                ${F.map(f => `
                    <div class="cl-filter ${f.ok?'ok':'off'}">
                        <div class="cl-filter-dot"></div>
                        <div class="cl-filter-text">
                            <div class="cl-filter-label">${f.label}</div>
                            <div class="cl-filter-val">${f.val}</div>
                        </div>
                    </div>`).join('')}
            </div>
            ${s.last_skip_reason ? `<div class="dim cl-skip">↳ skip: ${s.last_skip_reason}</div>` : ''}
        </div>`;

    // Model card
    const volColor = s.vol_regime==='OK'?'var(--up)':s.vol_regime==='NO_DATA'?'var(--fg-mute)':'var(--down)';
    const modelHtml = `
        <div class="cl-card">
            <div class="cl-card-title">Модель</div>
            <div class="cl-grid-4">
                <div><div class="cl-k">P_session</div><div class="cl-v cl-big">${fmtPct(s.p_session)}</div></div>
                <div><div class="cl-k">σ (годовая)</div><div class="cl-v">${s.sigma_annualized==null?'—':(s.sigma_annualized*100).toFixed(1)+'%'}</div></div>
                <div><div class="cl-k">momentum_z</div><div class="cl-v">${fmtSigned(s.momentum_z)}</div></div>
                <div><div class="cl-k">vol regime</div><div class="cl-v" style="color:${volColor}">${s.vol_regime||'—'}</div></div>
            </div>
        </div>`;

    // Session card
    const sessionHtml = `
        <div class="cl-card">
            <div class="cl-card-title">Сессия <span class="dim" style="font-weight:400">${s.current_slug||'—'}</span></div>
            <div class="cl-grid-4">
                <div><div class="cl-k">BTC open</div><div class="cl-v">$${s.current_btc_open?Number(s.current_btc_open).toFixed(2):'—'}</div></div>
                <div><div class="cl-k">BTC now</div><div class="cl-v">$${s.current_btc?Number(s.current_btc).toFixed(2):'—'}</div></div>
                <div><div class="cl-k">Прошло</div><div class="cl-v">${s.session_elapsed||0}с</div></div>
                <div><div class="cl-k">Осталось</div><div class="cl-v">${s.time_left||0}с</div></div>
            </div>
        </div>`;

    // Portfolio + on-chain
    const onchainList = (s.onchain_positions||[]).slice(0,5);
    const chainAge = s.last_chain_sync ? Math.floor(Date.now()/1000 - s.last_chain_sync) : null;
    const portfolioHtml = `
        <div class="cl-card">
            <div class="cl-card-title">Polymarket on-chain ${chainAge!=null?`<span class="dim" style="font-weight:400">· sync ${chainAge}с назад</span>`:''}</div>
            <div class="cl-grid-4">
                <div><div class="cl-k">USDC</div><div class="cl-v">$${portfolio.usdc_balance!=null?portfolio.usdc_balance.toFixed(2):'—'}</div></div>
                <div><div class="cl-k">Позиции (стоимость)</div><div class="cl-v">$${portfolio.portfolio_value!=null?portfolio.portfolio_value.toFixed(2):'—'}</div></div>
                <div><div class="cl-k">Итого</div><div class="cl-v">$${portfolio.total!=null?portfolio.total.toFixed(2):'—'}</div></div>
                <div><div class="cl-k">Открыто</div><div class="cl-v">${portfolio.positions_count||onchainList.length||0}</div></div>
            </div>
            ${onchainList.length ? `
                <table class="cl-onchain">
                    <thead><tr><th>Рынок</th><th>Size</th><th>Avg</th></tr></thead>
                    <tbody>${onchainList.map(p=>`<tr><td class="dim" style="max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${p.market||p.asset?.slice(0,16)||'—'}</td><td>${Number(p.size||0).toFixed(2)}</td><td>$${Number(p.avg_price||0).toFixed(3)}</td></tr>`).join('')}</tbody>
                </table>` : ''}
        </div>`;

    // Stats card
    const statsHtml = `
        <div class="cl-card">
            <div class="cl-card-title">Результаты</div>
            <div class="cl-grid-4">
                <div><div class="cl-k">Банк (state)</div><div class="cl-v">$${fmt2(s.bank)}</div></div>
                <div><div class="cl-k">P&L сегодня</div><div class="cl-v ${(s.pnl_today||0)>0?'cl-up':(s.pnl_today||0)<0?'cl-down':''}">${(s.pnl_today||0)>=0?'+':''}$${fmt2(s.pnl_today)}</div></div>
                <div><div class="cl-k">W / L</div><div class="cl-v">${s.wins||0} / ${s.losses||0}</div></div>
                <div><div class="cl-k">P&L всего</div><div class="cl-v ${(s.total_pnl||0)>0?'cl-up':(s.total_pnl||0)<0?'cl-down':''}">${(s.total_pnl||0)>=0?'+':''}$${fmt2(s.total_pnl)}</div></div>
            </div>
        </div>`;

    // ---- Config form ----
    const mkInput = (id, val, step, min, max, w=82) =>
        `<input id="${id}" type="number" step="${step}" ${min!=null?'min="'+min+'"':''} ${max!=null?'max="'+max+'"':''} value="${val}" onchange="saveScalperLiveConfig()" class="cl-input" style="width:${w}px">`;
    const configHtml = `
        <div class="cl-card">
            <div class="cl-card-title">Параметры</div>

            <div class="cl-form-group">
                <div class="cl-form-group-title">Вход (5 фильтров, AND)</div>
                <div class="cl-form-row">
                    <label>Entry edge ${mkInput('scl-edge', c.entry_edge??0.04, 0.005, 0, 0.3)}</label>
                    <label>P_session_min ${mkInput('scl-pentry', c.p_entry_min??0.62, 0.01, 0.5, 0.95)}</label>
                    <label>Max spread ${mkInput('scl-mxs', c.max_spread??0.03, 0.005, 0, 0.1)}</label>
                    <label>Max half-spread ${mkInput('scl-mxhs', c.max_half_spread??0.015, 0.005, 0, 0.05)}</label>
                </div>
                <div class="cl-form-row">
                    <label>Price band min ${mkInput('scl-pmin', c.price_min??0.25, 0.05, 0, 0.5)}</label>
                    <label>Price band max ${mkInput('scl-pmax', c.price_max??0.75, 0.05, 0.5, 1)}</label>
                    <label>|momentum_z| min ${mkInput('scl-mzmin', c.momentum_z_min??0.40, 0.1, 0, 3)}</label>
                </div>
            </div>

            <div class="cl-form-group">
                <div class="cl-form-group-title">Выход</div>
                <div class="cl-form-row">
                    <label>Take profit ${mkInput('scl-tp', c.exit_profit??0.04, 0.005, 0.005, 0.3)}</label>
                    <label>Stop loss ${mkInput('scl-sl', c.stop_loss??-0.08, 0.01, -0.5, 0)}</label>
                    <label>Reversal P-flip ${mkInput('scl-rev', c.reversal_p_flip??0.45, 0.01, 0.3, 0.55)}</label>
                </div>
            </div>

            <div class="cl-form-group">
                <div class="cl-form-group-title">Тайминги</div>
                <div class="cl-form-row">
                    <label>Start after ${mkInput('scl-start', c.start_after??20, 5, 0, 200, 70)}<span class="cl-unit">с</span></label>
                    <label>Stop before ${mkInput('scl-stop', c.stop_before??10, 1, 1, 60, 70)}<span class="cl-unit">с</span></label>
                    <label>Cooldown ${mkInput('scl-cd', c.cooldown??6, 1, 1, 120, 70)}<span class="cl-unit">с</span></label>
                    <label>Max/сессия ${mkInput('scl-maxt', c.max_trades_per_session??8, 1, 1, 50, 70)}</label>
                    <label>Pending timeout ${mkInput('scl-ptm', c.pending_timeout??12, 1, 3, 60, 70)}<span class="cl-unit">с</span></label>
                </div>
            </div>

            <div class="cl-form-group">
                <div class="cl-form-group-title">Модель</div>
                <div class="cl-form-row">
                    <label>λ EWMA ${mkInput('scl-lambda', c.ewma_lambda??0.94, 0.01, 0.8, 0.99)}</label>
                    <label>EWMA samples min ${mkInput('scl-ewn', c.ewma_min_samples??20, 1, 5, 200, 70)}</label>
                    <label>σ_ann min ${mkInput('scl-smin', c.min_sigma_ann??0.03, 0.01, 0, 1)}</label>
                    <label>σ_ann max ${mkInput('scl-smax', c.max_sigma_ann??2.0, 0.1, 0.1, 10)}</label>
                </div>
            </div>

            <div class="cl-form-group">
                <div class="cl-form-group-title">Размер и safety</div>
                <div class="cl-form-row">
                    <label>Shares ${mkInput('scl-shares', c.trade_size??5, 1, 1, 1000, 70)}</label>
                    <label>Капитал (paper) ${mkInput('scl-cap', c.capital??100, 10, 10, 10000, 90)}</label>
                    <label>Max loss/день ${mkInput('scl-maxloss', c.max_loss_per_day??20, 1, 1, 10000, 90)}</label>
                    <label>Max trades/день ${mkInput('scl-maxtrd', c.max_trades_per_day??200, 10, 10, 1000, 90)}</label>
                    <label>Chain sync ${mkInput('scl-chs', c.chain_sync_interval??60, 5, 10, 600, 70)}<span class="cl-unit">с</span></label>
                </div>
            </div>
        </div>`;

    // ---- Trades table: REAL PM fills from data-api ----
    const pmTrades = data.pm_trades || [];
    const roundTrips = data.round_trips || [];
    const pmSummary = data.pm_summary || {};
    // lookup: (slug|outcome) -> trip
    const tripByKey = {};
    roundTrips.forEach(r => { tripByKey[(r.slug||'') + '|' + (r.outcome||'')] = r; });
    // pm_trades come sorted newest-first; mark the FIRST occurrence of each group
    // (= most recent fill of that round-trip) to display the trip PnL once per group.
    const seenTrip = {};
    const statusChip = (st) => {
        if (st === 'won')    return '<span class="cl-chip" style="background:#1e3a26;color:#6b9d6b">WIN</span>';
        if (st === 'lost')   return '<span class="cl-chip" style="background:#3b2326;color:#c96442">LOSS</span>';
        if (st === 'closed') return '<span class="cl-chip" style="background:#2a3b50;color:#a4c8ff">CLOSED</span>';
        if (st === 'open')   return '<span class="cl-chip" style="background:#2a2b30;color:#a8aab2">OPEN</span>';
        if (st === 'orphan') return '<span class="cl-chip" style="background:#3b2f26;color:#d8a05c">?</span>';
        return '';
    };
    const tradesRows = pmTrades.slice(0, 80).map(t => {
        const time = t.ts ? new Date(t.ts*1000).toLocaleString('ru-RU', {hour:'2-digit', minute:'2-digit', second:'2-digit', day:'2-digit', month:'2-digit'}) : '—';
        const sideClass = t.side==='BUY' ? 'cl-up' : t.side==='SELL' ? 'cl-down' : '';
        const shortSlug = (t.slug||'').replace('btc-updown-5m-','');
        const hashShort = t.hash ? t.hash.slice(0,8)+'…' : '';
        const key = (t.slug||'') + '|' + (t.outcome||'');
        const trip = tripByKey[key];
        let pnlCell = '<td class="dim">·</td>';
        if (trip && !seenTrip[key]) {
            seenTrip[key] = true;
            const chip = statusChip(trip.status);
            if (trip.pnl !== null && trip.pnl !== undefined) {
                const pnl = Number(trip.pnl);
                const pct = trip.pnl_pct!=null ? (trip.pnl_pct*100) : null;
                const color = pnl > 0 ? '#6b9d6b' : (pnl < 0 ? '#c96442' : '#a8aab2');
                const sign = pnl > 0 ? '+' : '';
                const pctStr = pct!=null ? ` <span class="dim" style="font-size:10px">(${sign}${pct.toFixed(1)}%)</span>` : '';
                pnlCell = `<td style="color:${color};font-weight:600;white-space:nowrap" title="${trip.note||''}">${chip} ${sign}$${pnl.toFixed(2)}${pctStr}</td>`;
            } else {
                pnlCell = `<td class="dim" title="${trip.note||''}">${chip}</td>`;
            }
        }
        return `<tr>
            <td class="dim" style="white-space:nowrap">${time}</td>
            <td class="${sideClass}">${t.side||'—'}</td>
            <td>${t.outcome||'—'}</td>
            <td>$${Number(t.price||0).toFixed(3)}</td>
            <td>${Number(t.size||0).toFixed(2)}</td>
            <td>$${Number(t.usd||0).toFixed(2)}</td>
            ${pnlCell}
            <td class="dim" style="font-size:11px">${shortSlug}</td>
            <td class="dim" style="font-size:11px;font-family:'SF Mono',Menlo,monospace">${hashShort}</td>
        </tr>`;
    }).join('');
    const fin = pmSummary.finalized || 0;
    const totalPnl = Number(pmSummary.total_pnl || 0);
    const totalColor = totalPnl > 0 ? '#6b9d6b' : (totalPnl < 0 ? '#c96442' : '#a8aab2');
    const winRate = pmSummary.win_rate != null ? (pmSummary.win_rate*100).toFixed(0)+'%' : '—';
    const summaryBar = fin > 0 ? `
        <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:12px;font-family:var(--mono,monospace);margin:4px 0 12px 0;padding:8px 12px;background:#1a1b1f;border-radius:6px">
            <span class="dim">Закрытых:</span> <b>${fin}</b>
            <span class="dim">W/L:</span> <b style="color:#6b9d6b">${pmSummary.wins||0}</b>/<b style="color:#c96442">${pmSummary.losses||0}</b>
            <span class="dim">Win-rate:</span> <b>${winRate}</b>
            <span class="dim">Σ PnL:</span> <b style="color:${totalColor}">${totalPnl>=0?'+':''}$${totalPnl.toFixed(2)}</b>
            ${pmSummary.open ? `<span class="dim">· открытых:</span> <b>${pmSummary.open}</b>`:''}
            ${pmSummary.orphan ? `<span class="dim">· без исхода:</span> <b>${pmSummary.orphan}</b>`:''}
        </div>` : '';
    const tradesHtml = `
        <div class="cl-card">
            <div class="cl-card-title">Исполненные сделки · Polymarket data-api <span class="dim" style="font-weight:400">· BTC 5m · ${pmTrades.length}</span></div>
            ${summaryBar}
            ${pmTrades.length===0 ? '<div class="dim cl-empty">Пока нет исполненных сделок по BTC 5m на этом кошельке.</div>' :
              `<div class="cl-table-wrap"><table class="cl-trades">
                <thead><tr><th>Время</th><th>Side</th><th>Исход</th><th>Цена</th><th>Size</th><th>USD</th><th>PnL</th><th>Сессия</th><th>tx</th></tr></thead>
                <tbody>${tradesRows}</tbody>
              </table></div>`}
        </div>`;

    // ---- Compose ----
    el.innerHTML = `
        <div class="cl-wrap">
            <div class="cl-card cl-hero">
                <div class="cl-hero-left">
                    <div class="cl-hero-eyebrow">Scalper LIVE · BTC M5 · taker-only v2</div>
                    <div class="cl-hero-title">${statusDot} ${modeBadge}</div>
                    <div class="cl-hero-sub dim">${s.last_action||'idle'} · heartbeat ${hbAge}с · vol <span style="color:${volColor}">${s.vol_regime||'?'}</span></div>
                </div>
                <div class="cl-hero-right">
                    <button class="cl-btn ${isEnabled?'cl-btn-stop':'cl-btn-start'}" onclick="toggleScalperLive()">${isEnabled?'Остановить':'Запустить'}</button>
                    ${isPaper
                        ? '<button class="cl-btn cl-btn-danger" onclick="scalperLiveGoLive()">Включить LIVE</button>'
                        : '<button class="cl-btn cl-btn-warn" onclick="scalperLiveGoPaper()">Вернуть в PAPER</button>'}
                </div>
            </div>

            ${pendingHtml}
            ${posHtml}

            <div class="cl-two-col">
                ${sessionHtml}
                ${modelHtml}
            </div>

            <div class="cl-two-col">
                ${bookHtml}
                ${filtersHtml}
            </div>

            ${statsHtml}
            ${portfolioHtml}
            ${configHtml}
            ${tradesHtml}
        </div>
    `;
}

async function toggleScalperLive() {
    await fetch('/api/scalper_live/toggle', {method:'POST'});
    setTimeout(loadScalperLive, 200);
}
async function saveScalperLiveConfig() {
    const g = id => document.getElementById(id);
    const num = id => g(id) ? +g(id).value : undefined;
    const cfg = {
        // entry filters
        entry_edge:       num('scl-edge'),
        p_entry_min:      num('scl-pentry'),
        max_spread:       num('scl-mxs'),
        max_half_spread:  num('scl-mxhs'),
        price_min:        num('scl-pmin'),
        price_max:        num('scl-pmax'),
        momentum_z_min:   num('scl-mzmin'),
        // exit
        exit_profit:      num('scl-tp'),
        stop_loss:        num('scl-sl'),
        reversal_p_flip:  num('scl-rev'),
        // timing
        start_after:      num('scl-start'),
        stop_before:      num('scl-stop'),
        cooldown:         num('scl-cd'),
        max_trades_per_session: num('scl-maxt'),
        pending_timeout:  num('scl-ptm'),
        // model
        ewma_lambda:      num('scl-lambda'),
        ewma_min_samples: num('scl-ewn'),
        min_sigma_ann:    num('scl-smin'),
        max_sigma_ann:    num('scl-smax'),
        // sizing + safety
        trade_size:       num('scl-shares'),
        capital:          num('scl-cap'),
        max_loss_per_day: num('scl-maxloss'),
        max_trades_per_day: num('scl-maxtrd'),
        chain_sync_interval: num('scl-chs'),
    };
    // strip undefined (so missing inputs don't nuke existing config)
    Object.keys(cfg).forEach(k => cfg[k] === undefined && delete cfg[k]);
    await fetch('/api/scalper_live/config', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(cfg)});
}

async function scalperLiveGoLive() {
    if (!confirm('⚠ Включить SCALPER LIVE? Реальные FOK-ордера в Polymarket.')) return;
    const r = await fetch('/api/scalper_live/live', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({})});
    const d = await r.json();
    if (!d.ok) alert('Ошибка: '+(d.error||''));
    setTimeout(loadScalperLive, 200);
}
async function scalperLiveGoPaper() {
    if (!confirm('Вернуть Scalper в PAPER?')) return;
    await fetch('/api/scalper_live/paper', {method:'POST'});
    setTimeout(loadScalperLive, 200);
}

// ============================================================
// SCALPER LIVE ETH — ETH 5m clone of Scalper LIVE
// ============================================================
let scalpLiveEthTimer = null;
let scalpLiveEthInit = false;

async function loadScalperLiveEth() {
    const el = document.getElementById('panel-eth-m5');
    if (scalpLiveEthTimer) { clearInterval(scalpLiveEthTimer); scalpLiveEthTimer = null; }
    scalpLiveEthInit = false;
    el.innerHTML = '<div class="loading">Загрузка Scalper LIVE ETH...</div>';

    const refresh = async () => {
        try {
            const d = await fetchJSON('/api/scalper_live_eth/state?_t=' + Date.now());
            let portfolio = null;
            try { portfolio = await fetchJSON('/api/portfolio?_t=' + Date.now()); } catch(e) {}
            d.portfolio = portfolio;
            renderScalperLiveEth(el, d);
            scalpLiveEthInit = true;
        } catch(e) { console.error('scalp_live_eth refresh', e); }
    };
    await refresh();
    scalpLiveEthTimer = setInterval(() => {
        if (document.querySelector('#panel-eth-m5.active')) refresh();
        else { clearInterval(scalpLiveEthTimer); scalpLiveEthTimer = null; }
    }, 2000);
}

function renderScalperLiveEth(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const trades = data.recent_trades || [];
    const portfolio = data.portfolio || {};
    const isPaper = c.paper_mode;
    const isEnabled = c.enabled;
    const modeColor = isPaper ? '#ffa726' : '#ef5350';
    const modeText = isPaper ? 'PAPER' : 'LIVE 💰';
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    const botAlive = hbAge < 5;
    const fmtPct = v => v==null?'—':(v*100).toFixed(1)+'%';

    const posHtml = s.position_side ? `
        <div class="card highlight" style="border-color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">
            <h3 style="color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">ОТКРЫТАЯ ПОЗИЦИЯ</h3>
            <div class="grid-4">
                <div class="stat-box"><div class="value" style="color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">${s.position_side}</div><div class="label">Сторона</div></div>
                <div class="stat-box"><div class="value">$${s.position_entry_price?.toFixed(3)}</div><div class="label">Вход</div></div>
                <div class="stat-box"><div class="value">$${s.position_current_mid?.toFixed(3)||'—'}</div><div class="label">Текущая</div></div>
                <div class="stat-box"><div class="value ${(s.position_unrealized_pct||0)>0?'green':'red'}">${s.position_unrealized_pct!=null?((s.position_unrealized_pct>0?'+':'')+(s.position_unrealized_pct*100).toFixed(1)+'%'):'—'}</div><div class="label">Unrealized</div></div>
            </div>
        </div>` : '';

    el.innerHTML = `
        <div class="card highlight" style="border-color:${isEnabled?'#4caf50':'#555'}">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
                <div>
                    <h3 style="margin:0;font-size:14px;color:#ef5350">⚠ SCALPER LIVE — ETH 5m — реальные maker-ордера</h3>
                    <div style="font-size:22px;font-weight:700;margin-top:4px">
                        ${botAlive ? `<span class="${isEnabled?'green':'dim'}">${isEnabled?'● АКТИВЕН':'○ ВЫКЛЮЧЕН'}</span>` : '<span class="red">● НЕ ОТВЕЧАЕТ</span>'}
                        <span class="badge" style="background:${modeColor}20;color:${modeColor};margin-left:8px;font-size:12px;padding:4px 10px">${modeText}</span>
                    </div>
                    <div class="dim" style="font-size:11px;margin-top:4px">${s.last_action || 'idle'} · HB ${hbAge}с · vol: ${s.vol_regime||'?'}</div>
                </div>
                <div style="display:flex;gap:8px">
                    <button onclick="toggleScalperLiveEth()" style="background:${isEnabled?'#ef5350':'#4caf50'};color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">${isEnabled?'⏸ СТОП':'▶ СТАРТ'}</button>
                    ${isPaper?'<button onclick="scalperLiveEthGoLive()" style="background:#ef5350;color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">⚠ GO LIVE</button>':'<button onclick="scalperLiveEthGoPaper()" style="background:#ffa726;color:#0a0a0f;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">↩ PAPER</button>'}
                </div>
            </div>
        </div>

        <div class="card highlight" style="border-color:#8b5cf6">
            <div style="display:flex;justify-content:space-between;align-items:center">
                <h3 style="color:#8b5cf6;margin:0">ПОРТФЕЛЬ POLYMARKET</h3>
                <button onclick="refreshPortfolio()" style="background:#8b5cf6;color:#fff;border:none;padding:5px 12px;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600">Обновить баланс</button>
            </div>
            <div class="grid-4">
                <div class="stat-box"><div class="value" style="color:#8b5cf6">$${portfolio.usdc_balance!=null?portfolio.usdc_balance.toFixed(2):'—'}</div><div class="label">USDC</div></div>
                <div class="stat-box"><div class="value">$${portfolio.portfolio_value!=null?portfolio.portfolio_value.toFixed(2):'—'}</div><div class="label">Позиции</div></div>
                <div class="stat-box"><div class="value">$${portfolio.total!=null?portfolio.total.toFixed(2):'—'}</div><div class="label">Всего</div></div>
                <div class="stat-box"><div class="value">${portfolio.positions_count||0}</div><div class="label">Открыто</div></div>
            </div>
        </div>

        <div class="card">
            <h3>Параметры скальпера (ETH)</h3>
            <div class="controls">
                <label>Entry edge: <input id="etm5-edge" type="number" step="0.01" min="0" max="0.5" value="${c.entry_edge||0.07}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
                <label>P entry: <input id="etm5-pentry" type="number" step="0.01" min="0.5" max="0.95" value="${c.p_entry||0.68}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
                <label>Take profit: <input id="etm5-tp" type="number" step="0.005" min="0.005" max="0.2" value="${c.exit_profit||0.06}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
                <label>Stop loss: <input id="etm5-sl" type="number" step="0.01" min="-0.5" max="0" value="${c.stop_loss||-0.10}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
                <label>P exit: <input id="etm5-pexit" type="number" step="0.01" min="0.2" max="0.5" value="${c.p_exit||0.40}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
            </div>
            <div class="controls">
                <label>Bid offset: <input id="etm5-bido" type="number" step="0.01" min="0" max="0.1" value="${c.bid_offset||0.015}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
                <label>Ask offset: <input id="etm5-asko" type="number" step="0.01" min="0" max="0.1" value="${c.ask_offset||0.015}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
                <label>Start after: <input id="etm5-start" type="number" step="5" min="0" max="200" value="${c.start_after||25}" style="width:70px" onchange="saveScalperLiveEthConfig()">с</label>
                <label>Stop before: <input id="etm5-stop" type="number" step="1" min="1" max="60" value="${c.stop_before||5}" style="width:70px" onchange="saveScalperLiveEthConfig()">с</label>
                <label>Cooldown: <input id="etm5-cd" type="number" step="1" min="1" max="120" value="${c.cooldown||10}" style="width:70px" onchange="saveScalperLiveEthConfig()">с</label>
                <label>Max/сессия: <input id="etm5-maxt" type="number" step="1" min="1" max="500" value="${c.max_trades_per_session||100}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
            </div>
            <div class="controls">
                <label>λ EWMA: <input id="etm5-lambda" type="number" step="0.01" min="0.8" max="0.99" value="${c.ewma_lambda||0.92}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
                <label>Шеров: <input id="etm5-shares" type="number" min="1" max="1000" value="${c.trade_size||5}" style="width:70px" onchange="saveScalperLiveEthConfig()"></label>
                <label>Капитал: $<input id="etm5-cap" type="number" min="10" max="10000" value="${c.capital||30}" style="width:80px" onchange="saveScalperLiveEthConfig()"></label>
                <label>Max loss/день: $<input id="etm5-maxloss" type="number" min="1" max="10000" value="${c.max_loss_per_day||30}" style="width:80px" onchange="saveScalperLiveEthConfig()"></label>
                <label>Max сделок/день: <input id="etm5-maxtrd" type="number" min="10" max="2000" value="${c.max_trades_per_day||500}" style="width:80px" onchange="saveScalperLiveEthConfig()"></label>
            </div>
        </div>

        ${posHtml}

        <div class="grid-6">
            <div class="card"><div class="stat-box"><div class="value" style="font-size:18px">${fmtPct(s.p_session)}</div><div class="label">P_sess</div></div></div>
            <div class="card"><div class="stat-box"><div class="value" style="font-size:18px">${fmtPct(s.p_short)}</div><div class="label">P_short</div></div></div>
            <div class="card"><div class="stat-box"><div class="value green" style="font-size:18px">${s.current_up_mid?'$'+s.current_up_mid.toFixed(3):'—'}</div><div class="label">UP</div></div></div>
            <div class="card"><div class="stat-box"><div class="value red" style="font-size:18px">${s.current_down_mid?'$'+s.current_down_mid.toFixed(3):'—'}</div><div class="label">DOWN</div></div></div>
            <div class="card"><div class="stat-box"><div class="value" style="font-size:18px">${s.trades_in_session||0}/${c.max_trades_per_session||100}</div><div class="label">В сессии</div></div></div>
            <div class="card"><div class="stat-box"><div class="value blue" style="font-size:18px">${s.time_left||0}с</div><div class="label">Осталось</div></div></div>
        </div>

        <div class="grid-4">
            <div class="card"><div class="stat-box"><div class="value" style="color:${modeColor}">$${(s.bank||0).toFixed(2)}</div><div class="label">Банк</div></div></div>
            <div class="card"><div class="stat-box"><div class="value ${(s.pnl_today||0)>0?'green':(s.pnl_today||0)<0?'red':''}">${(s.pnl_today||0)>0?'+':''}$${(s.pnl_today||0).toFixed(2)}</div><div class="label">P&L сегодня</div></div></div>
            <div class="card"><div class="stat-box"><div class="value">${s.wins||0}/${s.losses||0}</div><div class="label">W / L</div></div></div>
            <div class="card"><div class="stat-box"><div class="value ${(s.total_pnl||0)>0?'green':(s.total_pnl||0)<0?'red':''}">${(s.total_pnl||0)>0?'+':''}$${(s.total_pnl||0).toFixed(2)}</div><div class="label">P&L всего</div></div></div>
        </div>

        ${(() => {
            const m = calcRoiSharpe(trades, c.capital||30);
            return '<div class="grid-2"><div class="card"><div class="stat-box"><div class="value '+(m.roi>0?'green':m.roi<0?'red':'')+'">'+(m.roi>0?'+':'')+m.roi.toFixed(2)+'%</div><div class="label">ROI</div></div></div><div class="card"><div class="stat-box"><div class="value '+(m.sharpe>0.15?'green':m.sharpe<0?'red':'')+'">'+ m.sharpe.toFixed(3)+'</div><div class="label">Sharpe</div></div></div></div>';
        })()}

        <div class="card">
            <h3>Round-trips (${trades.length})</h3>
            ${trades.length===0?'<div class="dim" style="padding:16px;text-align:center">Пока пусто</div>':'<div style="max-height:300px;overflow-y:auto"><table><tr><th>Время</th><th>M</th><th>Сторона</th><th>Вход</th><th>Выход</th><th>Δ%</th><th>P&L</th></tr>'+trades.map(t=>'<tr><td class="dim">'+new Date(t.entered_at*1000).toLocaleTimeString('ru-RU')+'</td><td><span class="badge" style="background:'+(t.paper?'rgba(255,167,38,0.2);color:#ffa726':'rgba(239,83,80,0.2);color:#ef5350')+'">'+(t.paper?'P':'L')+'</span></td><td><span class="badge '+((t.side||'').toLowerCase())+'">'+(t.side||'—')+'</span></td><td>$'+(t.entry_price?.toFixed(3)||'—')+'</td><td>'+(t.exit_price?'$'+t.exit_price.toFixed(3):'—')+'</td><td class="'+((t.pnl_pct||0)>0?'green':'red')+'">'+(t.pnl_pct!=null?((t.pnl_pct>0?'+':'')+(t.pnl_pct*100).toFixed(1)+'%'):'—')+'</td><td class="'+((t.pnl||0)>0?'win':(t.pnl||0)<0?'loss':'dim')+'">'+(t.pnl!=null?((t.pnl>0?'+':'')+'$'+t.pnl.toFixed(3)):'—')+'</td></tr>').join('')+'</table></div>'}
        </div>
    `;
}

async function toggleScalperLiveEth() {
    await fetch('/api/scalper_live_eth/toggle', {method:'POST'});
    setTimeout(loadScalperLiveEth, 200);
}
async function saveScalperLiveEthConfig() {
    const cfg = {
        entry_edge: +document.getElementById('etm5-edge').value,
        p_entry: +document.getElementById('etm5-pentry').value,
        exit_profit: +document.getElementById('etm5-tp').value,
        stop_loss: +document.getElementById('etm5-sl').value,
        p_exit: +document.getElementById('etm5-pexit').value,
        bid_offset: +document.getElementById('etm5-bido').value,
        ask_offset: +document.getElementById('etm5-asko').value,
        start_after: +document.getElementById('etm5-start').value,
        stop_before: +document.getElementById('etm5-stop').value,
        cooldown: +document.getElementById('etm5-cd').value,
        max_trades_per_session: +document.getElementById('etm5-maxt').value,
        ewma_lambda: +document.getElementById('etm5-lambda').value,
        trade_size: +document.getElementById('etm5-shares').value,
        capital: +document.getElementById('etm5-cap').value,
        max_loss_per_day: +document.getElementById('etm5-maxloss').value,
        max_trades_per_day: +document.getElementById('etm5-maxtrd').value,
    };
    await fetch('/api/scalper_live_eth/config', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(cfg)});
}
async function scalperLiveEthGoLive() {
    const p = prompt('⚠ SCALPER LIVE ETH — реальные maker-ордера. Пароль:');
    if (!p) return;
    const r = await fetch('/api/scalper_live_eth/live', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({password:p})});
    const d = await r.json();
    if (d.ok) alert('Scalper ETH в LIVE!'); else alert('Ошибка: '+(d.error||''));
    setTimeout(loadScalperLiveEth, 200);
}
async function scalperLiveEthGoPaper() {
    if (!confirm('Вернуть Scalper ETH в PAPER?')) return;
    await fetch('/api/scalper_live_eth/paper', {method:'POST'});
    setTimeout(loadScalperLiveEth, 200);
}

// ============================================================
// SCALPER 15M — control panel (static layout + 1s live updates)
// ============================================================
let scalp15Timer = null;
let scalp15PortfolioTimer = null;
let scalp15SessionTimer = null;
let scalp15Built = false;
let scalp15BuiltMode = null;     // track paper/live to rebuild on mode flip
let scalp15LastData = null;
let scalp15Portfolio = null;
let scalp15SessionCache = null;  // cached /api/sessions/<slug> response
let scalp15TradesFilter = 'all';
let scalp15SessionSlugLast = null;

// Chart state
let s15Chart = null, s15UpSeries = null, s15DownSeries = null, s15BtcSeries = null;
let s15ChartSlug = null, s15ChartResizeObs = null;

async function loadScalper15m() {
    const el = document.getElementById('panel-scalper-15m');
    if (scalp15Timer) { clearInterval(scalp15Timer); scalp15Timer = null; }
    if (scalp15PortfolioTimer) { clearInterval(scalp15PortfolioTimer); scalp15PortfolioTimer = null; }
    if (scalp15SessionTimer) { clearInterval(scalp15SessionTimer); scalp15SessionTimer = null; }
    scalp15Built = false;
    scalp15BuiltMode = null;
    scalp15LastData = null;
    scalp15Portfolio = null;
    scalp15SessionCache = null;
    _disposeS15Chart();
    el.innerHTML = '<div class="loading">Загрузка Scalper 15M...</div>';

    const refreshState = async () => {
        try {
            const d = await fetchJSON('/api/scalper_15m/state?_t=' + Date.now());
            scalp15LastData = d;
            const mode = (d.config?.paper_mode ? 'paper' : 'live');
            if (!scalp15Built || scalp15BuiltMode !== mode) {
                _buildScalp15Panel(el, d);
                scalp15Built = true;
                scalp15BuiltMode = mode;
            }
            _updateScalp15Panel(d);
        } catch(e) {
            console.error('scalp15 state err', e);
        }
    };

    const refreshPortfolio = async () => {
        try {
            scalp15Portfolio = await fetchJSON('/api/portfolio?_t=' + Date.now());
            _updateScalp15Portfolio();
        } catch(e) {}
    };

    const refreshSession = async () => {
        const slug = scalp15LastData?.state?.current_slug;
        if (!slug) return;
        try {
            const sess = await fetchJSON(`/api/sessions/${slug}?_t=` + Date.now());
            scalp15SessionCache = sess;
            _drawScalp15Chart();
        } catch(e) {}
    };

    await refreshState();
    await refreshPortfolio();
    await refreshSession();

    // State: every 500ms (2x faster per user request)
    scalp15Timer = setInterval(() => {
        if (document.querySelector('#panel-scalper-15m.active')) refreshState();
        else {
            clearInterval(scalp15Timer); scalp15Timer = null;
            if (scalp15PortfolioTimer) { clearInterval(scalp15PortfolioTimer); scalp15PortfolioTimer = null; }
            if (scalp15SessionTimer) { clearInterval(scalp15SessionTimer); scalp15SessionTimer = null; }
            _disposeS15Chart();
        }
    }, 500);
    // Session chart: every 2 sec (heavier endpoint, tick-level data)
    scalp15SessionTimer = setInterval(() => {
        if (document.querySelector('#panel-scalper-15m.active')) refreshSession();
    }, 2000);
    // Portfolio: every 15 sec (data-api rate-limited, cached server-side 10s)
    scalp15PortfolioTimer = setInterval(() => {
        if (document.querySelector('#panel-scalper-15m.active')) refreshPortfolio();
    }, 15000);
}

// (session refresh is inline in loadScalper15m via refreshSession closure)

// ------------- Static DOM build (once per mode) -------------
function _buildScalp15Panel(el, data) {
    const c = data.config || {};
    const isPaper = !!c.paper_mode;
    const modeColor = isPaper ? '#ffa726' : '#8b5cf6';
    const modeText = isPaper ? 'PAPER' : 'LIVE';
    const mc = (id, cls, inner) => `<div class="stat-box"><div class="value" id="${id}" ${cls?`class="${cls}"`:''}>—</div><div class="label">${inner}</div></div>`;

    // Config inputs (compact grid, always visible)
    const num = (id, val, step, min, max, w=56) =>
        `<input id="${id}" type="number" step="${step}" min="${min}" max="${max}" value="${val}" style="width:${w}px" onchange="saveScalper15mConfig()">`;

    el.innerHTML = `
      <style>
        /* Compact scope — all text/padding inside #panel-scalper-15m (Claude-style readable) */
        #panel-scalper-15m{font-size:13px;color:#e5e5ea}
        #panel-scalper-15m .card{padding:12px 14px;border-radius:8px;margin-bottom:8px}
        #panel-scalper-15m h3{font-size:12px;font-weight:500;letter-spacing:.08em;text-transform:uppercase;color:#c96442;margin:0}
        #panel-scalper-15m h4{margin:0 0 10px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#8b8d96;font-weight:500}
        #panel-scalper-15m .stat-box{padding:0}
        #panel-scalper-15m .stat-box .value{font-size:16px;font-weight:600;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
        #panel-scalper-15m .stat-box .label{font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;color:#8b8d96;margin-top:2px}
        #panel-scalper-15m table{font-size:12.5px}
        #panel-scalper-15m table th{font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;color:#8b8d96;font-weight:500;padding:8px 10px;border-bottom:1px solid rgba(255,255,255,0.06)}
        #panel-scalper-15m table td{padding:7px 10px;border-bottom:1px solid rgba(255,255,255,0.04)}
        #panel-scalper-15m table tr:last-child td{border-bottom:0}

        /* Auto-scaling 3-col layout — sides flex via fr, center takes the rest */
        #panel-scalper-15m.active{width:100%;max-width:none;box-sizing:border-box;padding:8px 14px}
        .s15-main-grid{display:grid;grid-template-columns:minmax(240px,1.4fr) minmax(540px,5.5fr) minmax(250px,1.6fr);gap:10px;align-items:start;width:100%}
        .s15-left-col{display:flex;flex-direction:column;gap:8px;position:sticky;top:8px;min-width:0}
        .s15-right-col{display:flex;flex-direction:column;gap:8px;position:sticky;top:8px;min-width:0}
        .s15-center-col{display:flex;flex-direction:column;gap:8px;min-width:0}
        .s15-main-col{display:flex;flex-direction:column;gap:0;min-width:0}
        .s15-left-mid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
        .s15-left-mid .card{margin:0;min-width:0}
        /* Chart grows with viewport height */
        .s15-chart-wrap{min-height:320px;height:clamp(320px,42vh,560px) !important}
        /* Narrow viewports: collapse right column under center */
        @media (max-width: 1280px){
          .s15-main-grid{grid-template-columns:minmax(220px,1fr) minmax(420px,3fr)}
          .s15-right-col{grid-column:1/-1;flex-direction:row;flex-wrap:wrap;position:static}
          .s15-right-col>.card{flex:1 1 260px;min-width:0}
        }
        @media (max-width: 820px){
          .s15-main-grid{grid-template-columns:1fr}
          .s15-right-col{flex-direction:column}
          .s15-left-col{position:static}
        }

        /* Control card — Claude-style, fixed message area + icon-row buttons */
        .s15-ctrl{padding:12px 14px;margin:0}
        .s15-ctrl .ctrl-title{font-size:10px;letter-spacing:.11em;text-transform:uppercase;font-weight:500;margin-bottom:8px}
        .s15-ctrl .ctrl-msg-box{background:rgba(255,255,255,0.025);border:1px solid rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;min-height:84px;display:flex;flex-direction:column;gap:6px;overflow:hidden}
        .s15-ctrl .ctrl-status{font-size:14.5px;font-weight:600;letter-spacing:-.005em;line-height:1.25;display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-height:22px}
        .s15-ctrl .ctrl-mode{display:inline-block;padding:2px 9px;border-radius:4px;font-size:10.5px;font-weight:600;letter-spacing:.05em}
        .s15-ctrl .ctrl-sub{font-size:11.5px;color:#8b8d96;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;min-height:34px}

        /* Merged KPI card with internal grouping — Claude-style */
        .s15-kpi-card{padding:12px 14px;margin:0}
        .s15-kpi-card .kpi-sect{font-size:10px;letter-spacing:.12em;text-transform:uppercase;color:#6b6b80;font-weight:500;margin:10px 0 5px;display:flex;align-items:center;gap:6px}
        .s15-kpi-card .kpi-sect:first-child{margin-top:0}
        .s15-kpi-card .kpi-sect::after{content:"";flex:1;height:1px;background:rgba(255,255,255,0.05)}
        .s15-kpi-card .kpi-row{display:flex;justify-content:space-between;align-items:baseline;padding:3px 0;gap:8px}
        .s15-kpi-card .kpi-row .k{font-size:11.5px;color:#8b8d96;letter-spacing:.03em;font-weight:400}
        .s15-kpi-card .kpi-row .v{font-size:13.5px;font-weight:600;font-variant-numeric:tabular-nums;text-align:right;letter-spacing:-.005em}

        /* Session chips card (moved from header to right of maker analytics area) */
        .s15-chips-card{padding:7px 8px;margin:0}
        .s15-chips-card .chips-row{display:grid;grid-template-columns:repeat(4,1fr);gap:4px}
        .s15-chips-card .hc{display:flex;flex-direction:column;padding:3px 7px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.05);border-radius:4px;min-width:0}
        .s15-chips-card .hc .hcl{font-size:8px;letter-spacing:.09em;text-transform:uppercase;color:#6b6b80;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .s15-chips-card .hc .hcv{font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums;color:#d0d0dc;line-height:1.3;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

        .s15-row3{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:6px}
        .s15-row3 .card{min-height:108px}
        .s15-sess-strip{display:flex;flex-wrap:wrap;gap:18px;margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.06)}
        .s15-sess-strip .ss{display:flex;flex-direction:column;gap:2px;min-width:80px}
        .s15-sess-strip .ssl{font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;color:#8b8d96}
        .s15-sess-strip .ssv{font-size:14px;font-weight:600;font-variant-numeric:tabular-nums}

        /* Chart + analytics side-by-side row */
        .s15-mid{display:grid;grid-template-columns:1.35fr 1fr;gap:6px;margin-bottom:6px}
        .s15-mid .card{margin:0}
        .s15-mid-analytics{display:flex;flex-direction:column;gap:6px}

        /* Maker-аналитика single-col grid for narrow sidebar (legacy) */
        .s15-kv-2col{display:grid;grid-template-columns:auto 1fr;gap:4px 10px;font-size:12.5px}
        .s15-kv-2col .k{color:#8b8d96;font-size:12px}
        .s15-kv-2col .v{font-weight:600;text-align:right;font-variant-numeric:tabular-nums;color:#e5e5ea}

        /* Maker analytics — minimalist tile (Claude-style, home-page blocks) */
        .s15-mk-mini{padding:10px 12px;display:grid;grid-template-columns:1fr 1fr;gap:8px 14px;margin:0}
        .s15-mk-mini .mm{display:flex;flex-direction:column;gap:2px;min-width:0}
        .s15-mk-mini .mml{font-size:9.5px;letter-spacing:.09em;text-transform:uppercase;color:#6b6b80;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .s15-mk-mini .mmv{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;color:#e5e5ea;letter-spacing:-.005em;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .s15-mk-mini .mmv.green{color:#4caf50}
        .s15-mk-mini .mmv.red{color:#ef5350}
        .s15-mk-mini .mmv.dim{color:#6b6b80}
        .s15-mk-mini.empty{color:#6b6b80;font-size:11px;text-align:center;grid-template-columns:1fr}

        .s15-kv{display:grid;grid-template-columns:auto 1fr;gap:4px 10px;font-size:12.5px}
        .s15-kv .k{color:#8b8d96;font-size:12px}
        .s15-kv .v{font-weight:600;text-align:right;font-variant-numeric:tabular-nums;color:#e5e5ea}

        .s15-progress{height:4px;background:rgba(255,255,255,0.05);border-radius:2px;overflow:hidden;margin:5px 0 1px}
        .s15-progress>span{display:block;height:100%;background:linear-gradient(90deg,#8b5cf6,#4fc3f7);transition:width .4s}

        .s15-tl{position:relative;height:8px;background:rgba(255,255,255,0.04);border-radius:2px;margin-top:5px;overflow:hidden}
        .s15-tl .warm{position:absolute;top:0;bottom:0;background:rgba(255,167,38,0.22)}
        .s15-tl .act {position:absolute;top:0;bottom:0;background:rgba(139,92,246,0.22)}
        .s15-tl .cold{position:absolute;top:0;bottom:0;background:rgba(239,83,80,0.22)}
        .s15-tl .cur {position:absolute;top:-1px;bottom:-1px;width:1.5px;background:#fff}

        .s15-cond{display:grid;grid-template-columns:1fr;gap:0;font-size:11.5px}
        .s15-cond .row{display:flex;justify-content:space-between;align-items:center;padding:3px 0;border-bottom:1px solid rgba(255,255,255,0.035);gap:8px;min-height:22px}
        .s15-cond .row:last-child{border-bottom:0}
        .s15-cond .row > span:first-child{display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto}
        .s15-cond .cond-ico{width:12px;height:12px;flex:0 0 12px;stroke-width:2.2}
        .s15-cond .lbl{color:#d0d0dc;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;letter-spacing:-.005em}
        .s15-cond .ok{color:#4caf50}
        .s15-cond .ok .lbl{color:#d0d0dc}
        .s15-cond .bad{color:#ef5350}
        .s15-cond .bad .lbl{color:#b5b5c0}
        .s15-cond .v{font-variant-numeric:tabular-nums;color:#8b8d96;font-size:10.5px;white-space:nowrap;flex:0 0 auto;max-width:42%;overflow:hidden;text-overflow:ellipsis}
        /* Compact card padding for right column */
        .s15-right-col .card{padding:10px 12px}
        .s15-right-col .card h4{font-size:10px;letter-spacing:.11em;text-transform:uppercase;color:#8b8d96;margin:0 0 8px;font-weight:500}
        .s15-right-col .s15-pos-empty{height:44px;font-size:10px}

        /* Config ribbon — inside left sidebar, 2-col narrow layout, Claude-style */
        .s15-cfg-top{display:grid;grid-template-columns:repeat(2,1fr);gap:6px 8px;align-items:end;padding:12px 14px;margin:0}
        .s15-cfg-top label{display:flex;flex-direction:column;gap:3px;color:#8b8d96;min-width:0}
        .s15-cfg-top label b{color:#c8c8d2;font-weight:500;font-size:10px;letter-spacing:.05em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .s15-cfg-top input[type=number],.s15-cfg-top select{background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);color:#e5e5ea;padding:5px 7px;border-radius:5px;font-size:12px;font-variant-numeric:tabular-nums;width:100%;box-sizing:border-box;min-width:0}
        .s15-cfg-top input[type=number]:focus,.s15-cfg-top select:focus{outline:none;border-color:#c96442}
        .s15-cfg-top .full{grid-column:1/-1}
        .s15-cfg-sect{grid-column:1/-1;display:flex;align-items:center;gap:8px;color:#8b8d96;font-size:10px;letter-spacing:.11em;text-transform:uppercase;font-weight:500;margin-top:8px}
        .s15-cfg-sect:first-child{margin-top:0}
        .s15-cfg-sect::after{content:"";flex:1;height:1px;background:rgba(255,255,255,0.05)}

        .s15-btn{border:none;border-radius:6px;padding:7px 12px;font-size:12.5px;font-weight:500;cursor:pointer;letter-spacing:.01em;transition:filter .15s}
        .s15-btn.danger {background:rgba(239,83,80,0.85); color:#fff}
        .s15-btn.warn   {background:rgba(255,167,38,0.9); color:#0a0a0f}
        .s15-btn.primary{background:rgba(201,100,66,0.9); color:#fff}
        .s15-btn.muted  {background:rgba(255,255,255,0.07);color:#e5e5ea}
        .s15-btn:hover{filter:brightness(1.15)}

        /* Icon-only control buttons — minimalist, square, one row */
        .s15-icon-row{display:flex;flex-direction:row;gap:6px;margin-top:10px;flex-wrap:nowrap;justify-content:space-between}
        .s15-ibtn{width:34px;height:34px;flex:1 1 34px;max-width:44px;border:1px solid rgba(255,255,255,0.1);border-radius:8px;background:rgba(255,255,255,0.04);color:#e5e5ea;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;transition:all .15s ease}
        .s15-ibtn svg{width:18px;height:18px;display:block}
        .s15-ibtn:hover{background:rgba(255,255,255,0.09);border-color:rgba(255,255,255,0.2);transform:translateY(-1px)}
        .s15-ibtn:active{transform:translateY(0)}
        .s15-ibtn.primary{background:rgba(201,100,66,0.18);border-color:rgba(201,100,66,0.45);color:#e39577}
        .s15-ibtn.primary:hover{background:rgba(201,100,66,0.3);border-color:#c96442;color:#fff}
        .s15-ibtn.warn{background:rgba(255,167,38,0.16);border-color:rgba(255,167,38,0.4);color:#ffa726}
        .s15-ibtn.warn:hover{background:rgba(255,167,38,0.28);color:#fff}
        .s15-ibtn.danger{background:rgba(239,83,80,0.16);border-color:rgba(239,83,80,0.4);color:#ef5350}
        .s15-ibtn.danger:hover{background:rgba(239,83,80,0.28);color:#fff}
        .s15-ibtn.muted{color:#8b8d96}
        .s15-ibtn.muted:hover{color:#e5e5ea}

        .s15-pos-empty{display:flex;align-items:center;justify-content:center;height:72px;color:#4a4a5a;font-size:10.5px;letter-spacing:.04em}

        .s15-chip{display:inline-block;padding:1px 6px;border-radius:3px;font-size:9px;font-weight:600;letter-spacing:.05em}

        /* Polymarket-style chart */
        .s15-pm-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;margin-bottom:8px}
        .s15-pm-head .pm-l{display:flex;gap:16px;flex-wrap:wrap}
        .s15-pm-head .pm-block{min-width:90px}
        .s15-pm-head .pm-label{font-size:9px;letter-spacing:.09em;text-transform:uppercase;color:#6b6b80}
        .s15-pm-head .pm-val{font-size:17px;font-weight:600;letter-spacing:-.01em;font-variant-numeric:tabular-nums;margin-top:2px}
        .s15-pm-head .pm-delta{display:inline-flex;align-items:center;gap:3px;margin-left:4px;padding:1px 6px;border-radius:10px;font-size:10px;font-weight:600;font-variant-numeric:tabular-nums}
        .s15-pm-head .pm-delta.up{background:rgba(76,175,80,0.16);color:#4caf50}
        .s15-pm-head .pm-delta.down{background:rgba(239,83,80,0.16);color:#ef5350}
        .s15-pm-head .pm-meta{font-size:10px;color:#6b6b80;margin-top:2px;letter-spacing:.02em}

        .s15-chart-wrap{position:relative;height:260px;background:rgba(255,255,255,0.015);border-radius:5px;border:1px solid rgba(255,255,255,0.04)}
        #s15-chart{position:absolute;inset:0}
        .s15-chart-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#4a4a5a;font-size:10.5px}

        .s15-trades-tools{display:flex;gap:4px;align-items:center;flex-wrap:wrap}
        .s15-trades-tools button{background:rgba(255,255,255,0.04);color:#aaa;border:none;padding:3px 9px;border-radius:3px;cursor:pointer;font-size:10px;letter-spacing:.03em}
        .s15-trades-tools button.active{background:rgba(139,92,246,0.9);color:#fff}
        .s15-trades-tools button:hover{background:rgba(255,255,255,0.08)}

        .s15-mini-bar{height:3px;background:rgba(255,255,255,0.05);border-radius:2px;overflow:hidden;margin-top:2px}
        .s15-mini-bar>span{display:block;height:100%}

        .s15-sync-tag{display:inline-flex;align-items:center;gap:3px;padding:0 4px;border-radius:3px;font-size:8.5px;font-weight:600;letter-spacing:.04em;margin-left:4px}
        .s15-sync-tag.sync{background:rgba(76,175,80,0.16);color:#4caf50}
        .s15-sync-tag.nosync{background:rgba(239,83,80,0.16);color:#ef5350}
        .s15-sync-tag.paper{background:rgba(255,167,38,0.16);color:#ffa726}
      </style>

      <!-- (Header removed — status & buttons moved into left sidebar control card) -->
      <!-- (Session chips moved to right column above Maker-аналитика) -->


      <!-- Main 2-col grid: left sidebar (control + KPI merged) + main content -->
      <div class="s15-main-grid">

        <!-- LEFT: sidebar — vertical control card + merged KPI card -->
        <div class="s15-left-col">

          <!-- Control card (title + fixed-size message box + icon-row buttons) -->
          <div class="card s15-ctrl" style="border:1px solid ${modeColor}40">
            <div class="ctrl-title" style="color:${modeColor}">SCALPER 15M</div>
            <div class="ctrl-msg-box">
              <div class="ctrl-status" id="s15-hd">—</div>
              <div id="s15-hd-sub" class="ctrl-sub">—</div>
            </div>
            <div class="ctrl-btns s15-icon-row">
              <button id="s15-btn-toggle" class="s15-ibtn primary" onclick="toggleScalper15m()" title="Старт / Стоп">
                <svg id="s15-ibtn-toggle-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4" fill="currentColor"/></svg>
              </button>
              <button id="s15-btn-mode" class="s15-ibtn warn" onclick="scalp15ToggleMode()" title="Режим: PAPER / LIVE">
                <svg id="s15-ibtn-mode-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
              </button>
              <button class="s15-ibtn muted" onclick="scalp15CancelPending()" title="Отменить pending ордер">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
              </button>
              <button class="s15-ibtn danger" onclick="scalp15ForceClose()" title="Force Close — закрыть позицию">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
              </button>
              <button class="s15-ibtn muted" onclick="scalp15ResetSession()" title="Reset — обнулить счётчики">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
              </button>
            </div>
          </div>

          <!-- Capital (full-width) -->
          <div class="card s15-kpi-card">
            <div class="kpi-sect">Капитал</div>
            <div class="kpi-row"><span class="k">USDC real</span><span class="v" id="s15-usdc" style="color:${modeColor}">—</span></div>
            <div class="kpi-row"><span class="k">Equity</span>   <span class="v" id="s15-equity">—</span></div>

            <div class="kpi-sect">PnL</div>
            <div class="kpi-row"><span class="k">Сегодня</span>  <span class="v" id="s15-pnl-today">—</span></div>
            <div class="kpi-row"><span class="k">Всего</span>    <span class="v" id="s15-pnl-total">—</span></div>

            <div class="kpi-sect">Результаты</div>
            <div class="kpi-row"><span class="k">W / L</span>    <span class="v" id="s15-wl">—</span></div>
            <div class="kpi-row"><span class="k">Winrate</span>  <span class="v" id="s15-winrate">—</span></div>
            <div class="kpi-row"><span class="k">Avg / trade</span><span class="v" id="s15-avgtrade">—</span></div>

            <div class="kpi-sect">Performance</div>
            <div class="kpi-row"><span class="k">ROI</span>      <span class="v" id="s15-roi">—</span></div>
            <div class="kpi-row"><span class="k">Sharpe</span>   <span class="v" id="s15-sharpe">—</span></div>
          </div>

          <!-- Maker analytics — minimalist tile under Capital -->
          <div class="card s15-mk-mini" id="s15-maker-stats">—</div>

          <!-- Config ribbon (moved into sidebar, compact 2-col layout) -->
          <div class="card s15-cfg-top">
            <div class="s15-cfg-sect">Стратегия — вход</div>
            <label><b>Entry edge</b>     ${num('s15-edge',   c.entry_edge||0.05,   '0.01',  0,    0.5)}</label>
            <label><b>P entry</b>        ${num('s15-pentry', c.p_entry||0.70,      '0.01',  0.5,  0.95)}</label>
            <label><b>σ min</b>          ${num('s15-smin',   c.min_sigma_ann||0.05,'0.01',  0,    1)}</label>
            <label><b>σ max</b>          ${num('s15-smax',   c.max_sigma_ann||2.00,'0.1',   0.5,  5)}</label>
            <label><b>λ EWMA</b>         ${num('s15-lambda', c.ewma_lambda||0.94,  '0.01',  0.80, 0.99)}</label>
            <label><b>Bid offset</b>     ${num('s15-bido',   c.bid_offset||0.01,   '0.005', 0,    0.1)}</label>
            <label><b>Start, с</b>       ${num('s15-start',  c.start_after||60,    '5',     0,    600)}</label>
            <label><b>Cooldown, с</b>    ${num('s15-cd',     c.cooldown||15,       '1',     1,    120)}</label>
            <label><b>Max/сессию</b>     ${num('s15-maxt',   c.max_trades_per_session||6, '1', 1, 50)}</label>
            <label class="full"><b>Сайзинг</b>
              <select id="s15-size-mode" onchange="_s15SyncSizingMode();saveScalper15mConfig()">
                <option value="fixed" ${(c.sizing_mode!=='kelly')?'selected':''}>Фикс. шеры</option>
                <option value="kelly" ${(c.sizing_mode==='kelly')?'selected':''}>Kelly fraction</option>
              </select>
            </label>
            <label class="full" id="s15-shares-row"><b>Шер / сделку</b>
              ${num('s15-shares', c.trade_size||5, '1', 1, 1000)}
            </label>
            <label class="full" id="s15-kelly-row"><b>Kelly fraction</b>
              <select id="s15-kelly" onchange="saveScalper15mConfig()">
                <option value="1"     ${(c.kelly_fraction==1)?'selected':''}>Kelly full</option>
                <option value="0.5"   ${(c.kelly_fraction==null||c.kelly_fraction==0.5)?'selected':''}>Kelly 1/2</option>
                <option value="0.3333"${(c.kelly_fraction&&Math.abs(c.kelly_fraction-0.3333)<0.01)?'selected':''}>Kelly 1/3</option>
                <option value="0.25"  ${(c.kelly_fraction==0.25)?'selected':''}>Kelly 1/4</option>
                <option value="0.2"   ${(c.kelly_fraction==0.2)?'selected':''}>Kelly 1/5</option>
                <option value="0.1667"${(c.kelly_fraction&&Math.abs(c.kelly_fraction-0.1667)<0.01)?'selected':''}>Kelly 1/6</option>
              </select>
            </label>

            <div class="s15-cfg-sect">Выход и исполнение</div>
            <label><b>Take profit</b>    ${num('s15-tp',     c.exit_profit||0.03,  '0.005', 0.005,0.2)}</label>
            <label><b>Stop loss</b>      ${num('s15-sl',     c.stop_loss||-0.08,   '0.01',  -0.5, 0)}</label>
            <label><b>P exit</b>         ${num('s15-pexit',  c.p_exit||0.40,       '0.01',  0.2,  0.5)}</label>
            <label><b>Ask offset</b>     ${num('s15-asko',   c.ask_offset||0.01,   '0.005', 0,    0.1)}</label>
            <label><b>Stop, с</b>        ${num('s15-stop',   c.stop_before||10,    '1',     1,    120)}</label>
            <label><b>Fill t/o, с</b>    ${num('s15-ftmo',   c.fill_timeout||20,   '1',     5,    120)}</label>
            <label><b>Poll, с</b>        ${num('s15-fpoll',  c.fill_poll_interval||2, '1',  1,    10)}</label>
          </div>

        </div>

        <!-- CENTER: chart + round-trips -->
        <div class="s15-center-col">

          <div class="card s15-chart-card" style="padding:10px 14px">
              <div class="s15-pm-head">
                <div class="pm-l">
                  <div class="pm-block">
                    <div class="pm-label">Price To Beat</div>
                    <div class="pm-val" id="s15-pm-target" style="color:#a0a0b0">—</div>
                    <div class="pm-meta">BTC open <span id="s15-sess-btc-open">—</span></div>
                  </div>
                  <div class="pm-block">
                    <div class="pm-label">Current Price</div>
                    <div><span class="pm-val" id="s15-pm-current">—</span><span id="s15-pm-delta" class="pm-delta up" style="display:none">—</span></div>
                    <div class="pm-meta" id="s15-pm-meta">—</div>
                  </div>
                </div>
                <div style="text-align:right">
                  <div class="pm-label">Bitcoin Up / Down — 15 Minutes</div>
                  <div class="pm-meta" id="s15-pm-window">—</div>
                  <div class="pm-meta" id="s15-sess-time">—</div>
                </div>
              </div>
              <div class="s15-chart-wrap">
                <div id="s15-chart"></div>
                <div class="s15-chart-empty" id="s15-chart-empty">Нет данных сессии</div>
              </div>
              <div class="s15-tl" id="s15-tl" title="Прогресс сессии: warm-up → active → cool-down">
                <div class="warm" id="s15-tl-warm"></div>
                <div class="act"  id="s15-tl-act"></div>
                <div class="cold" id="s15-tl-cold"></div>
                <div class="cur"  id="s15-tl-cur"></div>
              </div>
              <div class="s15-sess-strip">
                <div class="ss"><span class="ssl">σ ann</span><span class="ssv" id="s15-sess-sigma">—</span></div>
                <div class="ss"><span class="ssl">Trades</span><span class="ssv" id="s15-hc-trades">—</span></div>
                <div class="ss"><span class="ssl">UP mid</span><span class="ssv" id="s15-hc-upmid">—</span></div>
              </div>
            </div>

          <!-- Trades (round-trips, enriched with portfolio sync) -->
          <div class="card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:10px;flex-wrap:wrap">
              <h4 id="s15-trades-title">Round-trips</h4>
              <div class="s15-trades-tools">
                <span class="dim" style="font-size:10px">Sync с Polymarket:</span>
                <span id="s15-trades-sync" style="font-size:10px;color:#888">—</span>
                <span style="width:10px"></span>
                <span class="dim" style="font-size:10px">Фильтр:</span>
                <button data-f="all"       class="active" onclick="scalp15SetFilter('all')">Все</button>
                <button data-f="settled"   onclick="scalp15SetFilter('settled')">Закрытые</button>
                <button data-f="open"      onclick="scalp15SetFilter('open')">Открытые</button>
                <button data-f="pending"   onclick="scalp15SetFilter('pending')">Pending</button>
                <button data-f="cancelled" onclick="scalp15SetFilter('cancelled')">Cancelled</button>
                <button data-f="error"     onclick="scalp15SetFilter('error')">Errors</button>
              </div>
            </div>
            <div id="s15-trades-body">—</div>
          </div>

        </div> <!-- /s15-center-col -->

        <!-- RIGHT: Position / Maker-order / Conditions -->
        <div class="s15-right-col">
          <div class="card">
            <h4>Позиция</h4>
            <div id="s15-pos-body"><div class="s15-pos-empty">—</div></div>
          </div>
          <div class="card">
            <h4>Maker-ордер</h4>
            <div id="s15-pend-body"><div class="s15-pos-empty">—</div></div>
          </div>
          <div class="card">
            <h4>Почему не входит</h4>
            <div class="s15-cond" id="s15-cond">—</div>
          </div>
        </div>
      </div> <!-- /s15-main-grid -->
    `;

    // Repaint filter buttons
    scalp15SetFilter(scalp15TradesFilter);
    // Initial sync of sizing-mode UI (show/hide shares vs kelly field)
    if (typeof _s15SyncSizingMode === 'function') _s15SyncSizingMode();
}

// Toggle visibility of Шер/сделку vs Kelly dropdown based on sizing mode
function _s15SyncSizingMode() {
    const mode = document.getElementById('s15-size-mode')?.value || 'fixed';
    const sharesRow = document.getElementById('s15-shares-row');
    const kellyRow  = document.getElementById('s15-kelly-row');
    if (sharesRow) sharesRow.style.display = (mode === 'fixed') ? '' : 'none';
    if (kellyRow)  kellyRow.style.display  = (mode === 'kelly') ? '' : 'none';
}

// ------------- 1s update (no innerHTML on main areas) -------------
function _updateScalp15Panel(data) {
    const s = data.state || {};
    const c = data.config || {};
    const isPaper = !!c.paper_mode;
    const isEnabled = !!c.enabled;
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    const botAlive = hbAge < 5;

    const setText = (id, v) => { const n = document.getElementById(id); if (n) n.textContent = v; };
    const setHtml = (id, v) => { const n = document.getElementById(id); if (n) n.innerHTML = v; };

    // Control card — vertical status
    const stText = botAlive ? (isEnabled ? '● АКТИВЕН' : '○ ВЫКЛЮЧЕН') : '● НЕ ОТВЕЧАЕТ';
    const stColor = !botAlive ? '#ef5350' : (isEnabled ? '#4caf50' : '#888');
    setHtml('s15-hd', `<div style="color:${stColor}">${stText}</div><span class="ctrl-mode" style="background:${isPaper?'rgba(255,167,38,0.18)':'rgba(139,92,246,0.18)'};color:${isPaper?'#ffa726':'#8b5cf6'}">${isPaper?'PAPER':'LIVE'}</span>`);
    setHtml('s15-hd-sub', `${s.last_action || 'idle'}<br>HB ${hbAge}с · vol: ${s.vol_regime||'?'}`);

    // Session strip — Trades / UP mid (merged into chart card)
    setText('s15-hc-trades', `${s.trades_in_session||0}/${c.max_trades_per_session||6}`);
    const upm = s.current_up_mid;
    setText('s15-hc-upmid', upm==null ? '—' : `${(upm*100).toFixed(1)}%`);

    // Toggle buttons — icon-only
    const tb = document.getElementById('s15-btn-toggle');
    if (tb) {
        // Pause icon when running; Play icon when stopped
        const svg = isEnabled
          ? '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>'
          : '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
        tb.innerHTML = svg;
        tb.className = 's15-ibtn ' + (isEnabled ? 'danger' : 'primary');
        tb.title = isEnabled ? 'Остановить бота' : 'Запустить бота';
    }
    const mb = document.getElementById('s15-btn-mode');
    if (mb) {
        // Paper → shield(LIVE target), Live → papers icon
        const svg = isPaper
          ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2" fill="currentColor"/></svg>'
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
        mb.innerHTML = svg;
        mb.className = 's15-ibtn ' + (isPaper ? 'primary' : 'warn');
        mb.title = isPaper ? 'Переключить в LIVE' : 'Переключить в PAPER';
    }

    // Metrics strip
    const modeColor = isPaper ? '#ffa726' : '#8b5cf6';
    setText('s15-bank', `$${(s.bank||0).toFixed(2)}`);

    // Real USDC + Equity (portfolio sync)
    const pf = scalp15Portfolio || {};
    const usdc = pf.usdc_balance;
    setHtml('s15-usdc', usdc==null ? '<span class="dim">—</span>' : `$${usdc.toFixed(2)}`);
    const equity = (pf.total!=null) ? pf.total : (usdc!=null ? usdc : null);
    setHtml('s15-equity', equity==null ? '<span class="dim">—</span>' : `$${equity.toFixed(2)}`);

    const pnlT = s.pnl_today||0;
    setHtml('s15-pnl-today', `<span class="${pnlT>0?'green':pnlT<0?'red':''}">${pnlT>0?'+':''}$${pnlT.toFixed(2)}</span>`);
    const pnlA = s.total_pnl||0;
    setHtml('s15-pnl-total', `<span class="${pnlA>0?'green':pnlA<0?'red':''}">${pnlA>0?'+':''}$${pnlA.toFixed(2)}</span>`);
    setText('s15-wl', `${s.wins||0} / ${s.losses||0}`);

    const totalSettled = (s.wins||0) + (s.losses||0);
    const winrate = totalSettled > 0 ? (s.wins||0) / totalSettled : 0;
    setHtml('s15-winrate', totalSettled === 0 ? '<span class="dim">—</span>' :
        `<span class="${winrate>=0.55?'green':winrate<0.45?'red':''}">${(winrate*100).toFixed(0)}%</span>`);

    const trades = data.recent_trades || [];
    const metrics = (typeof calcRoiSharpe === 'function') ? calcRoiSharpe(trades, c.capital||100) : {roi:0,sharpe:0};
    setHtml('s15-roi', `<span class="${metrics.roi>0?'green':metrics.roi<0?'red':''}">${metrics.roi>0?'+':''}${metrics.roi.toFixed(2)}%</span>`);
    setHtml('s15-sharpe', `<span class="${metrics.sharpe>0.15?'green':metrics.sharpe<0?'red':''}">${metrics.sharpe.toFixed(3)}</span>`);

    const settledTr = trades.filter(t => t.status==='settled' && t.pnl!=null);
    const avgTrade = settledTr.length > 0 ? settledTr.reduce((a,t)=>a+(t.pnl||0),0)/settledTr.length : null;
    setHtml('s15-avgtrade', avgTrade==null ? '<span class="dim">—</span>' :
        `<span class="${avgTrade>0?'green':avgTrade<0?'red':''}">${avgTrade>0?'+':''}$${avgTrade.toFixed(3)}</span>`);

    // Chart header (Polymarket-style)
    _renderScalp15ChartHead(s, c);

    // Chart-card session info (BTC open + sess time; σ ann kept in strip below chart)
    setText('s15-sess-btc-open', s.current_btc_open ? `$${Number(s.current_btc_open).toFixed(2)}` : '—');
    const sigmaA = s.sigma_annualized;
    setText('s15-sess-sigma', sigmaA==null ? '—' : `${(sigmaA*100).toFixed(1)}%`);
    setText('s15-sess-time', `${s.session_elapsed||0}с / ост ${s.time_left||0}с`);

    // Timeline
    const dur = Math.max(1, (s.session_elapsed||0) + (s.time_left||0));
    const startAfter = c.start_after||60;
    const stopBefore = c.stop_before||10;
    const warmEnd = Math.min(100, startAfter / dur * 100);
    const coldStart = Math.max(0, (dur - stopBefore) / dur * 100);
    const cur = Math.min(100, (s.session_elapsed||0) / dur * 100);
    const tl = document.getElementById('s15-tl-warm'); if (tl) tl.style.cssText = `left:0;width:${warmEnd}%`;
    const ta = document.getElementById('s15-tl-act');  if (ta) ta.style.cssText = `left:${warmEnd}%;width:${Math.max(0,coldStart-warmEnd)}%`;
    const tc = document.getElementById('s15-tl-cold'); if (tc) tc.style.cssText = `left:${coldStart}%;width:${Math.max(0,100-coldStart)}%`;
    const tcur = document.getElementById('s15-tl-cur'); if (tcur) tcur.style.left = `${cur}%`;

    // Position card
    _renderScalp15Position(s, c);

    // Pending card
    _renderScalp15Pending(s, c);

    // Conditions
    _renderScalp15Conditions(s, c);

    // Maker analytics
    _renderScalp15MakerStats(trades);

    // Trades
    _renderScalp15Trades(trades, c);
}

function _renderScalp15Position(s, c) {
    const body = document.getElementById('s15-pos-body');
    if (!body) return;
    if (!s.position_side) {
        // Show orphan if present (on-chain shares not attributed to any live trade)
        if (s.orphan_side && s.orphan_qty > 0) {
            const oSideColor = s.orphan_side === 'Up' ? '#4caf50' : '#ef5350';
            const hasOrder = !!s.orphan_order_id;
            const waited = hasOrder && s.orphan_submit_ts
                ? Math.max(0, Math.round(Date.now()/1000 - s.orphan_submit_ts)) : 0;
            body.innerHTML = `
              <div style="display:flex;align-items:center;gap:6px;margin-bottom:5px">
                <span class="s15-chip" style="background:rgba(255,167,38,0.22);color:#ffa726">ORPHAN</span>
                <span class="s15-chip" style="background:${oSideColor}30;color:${oSideColor}">${s.orphan_side.toUpperCase()}</span>
                <span style="font-size:11px;font-weight:500">× ${s.orphan_qty}</span>
                <span style="font-size:9.5px;color:#6b6b80;margin-left:auto">${hasOrder?(waited+'с'):'ищу'}</span>
              </div>
              <div class="s15-kv">
                <div class="k">SELL @</div><div class="v">${s.orphan_price?('$'+s.orphan_price.toFixed(3)):'—'}</div>
                <div class="k">Статус</div><div class="v">${hasOrder?'maker в стакане':'ожидание'}</div>
                <div class="k">Order</div><div class="v" style="font-family:ui-monospace,monospace;font-size:9px">${(s.orphan_order_id||'—').slice(0,12)}${s.orphan_order_id?'…':''}</div>
              </div>
              <div style="font-size:9.5px;color:#6b6b80;margin-top:6px;line-height:1.35">Шеры на Polymarket не привязаны к live-сделке — продаём maker-ордером, новые входы заблокированы.</div>
            `;
            return;
        }
        body.innerHTML = '<div class="s15-pos-empty">— нет открытой позиции —</div>';
        return;
    }
    const u = s.position_unrealized_pct;
    const sideColor = s.position_side === 'Up' ? '#4caf50' : '#ef5350';
    body.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:5px">
        <span class="s15-chip" style="background:${sideColor}30;color:${sideColor}">${s.position_side.toUpperCase()}</span>
        <span style="font-size:11px;font-weight:500">× ${s.position_qty||0}</span>
        <span style="font-size:9.5px;color:#6b6b80;margin-left:auto">${Math.max(0,(s.session_elapsed||0)-(s.position_entry_tick||0))}с</span>
      </div>
      <div class="s15-kv">
        <div class="k">Вход</div><div class="v">$${s.position_entry_price?.toFixed(3)||'—'}</div>
        <div class="k">Текущая</div><div class="v">$${s.position_current_mid?.toFixed(3)||'—'}</div>
        <div class="k">Unrealized</div><div class="v"><span class="${(u||0)>0?'green':(u||0)<0?'red':''}">${u==null?'—':((u>0?'+':'')+(u*100).toFixed(2)+'%')}</span></div>
        <div class="k">TP / SL</div><div class="v">+${((c.exit_profit||0)*100).toFixed(1)}% / ${((c.stop_loss||0)*100).toFixed(1)}%</div>
      </div>
    `;
}

function _renderScalp15Pending(s, c) {
    const body = document.getElementById('s15-pend-body');
    if (!body) return;
    if (!s.pending_order_id) {
        body.innerHTML = '<div class="s15-pos-empty">— нет ожидающих ордеров —</div>';
        return;
    }
    const intent = s.pending_intent || '?';
    const intentColor = intent === 'OPEN' ? '#4caf50' : '#ffa726';
    const intentLabel = intent === 'OPEN' ? 'BUY → открыть' : 'SELL → закрыть';
    const elapsed = s.pending_submit_ts ? Math.max(0, Date.now()/1000 - s.pending_submit_ts) : 0;
    const tmo = c.fill_timeout || 20;
    const pct = Math.min(100, elapsed / tmo * 100);
    const tleft = Math.max(0, tmo - elapsed);
    const matched = s.pending_size_matched || 0;
    const qty = s.pending_qty || 0;
    const matchPct = qty > 0 ? Math.min(100, matched / qty * 100) : 0;

    body.innerHTML = `
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:5px">
        <span class="s15-chip" style="background:${intentColor}30;color:${intentColor}">${intentLabel}</span>
        <span style="font-size:9.5px;color:#6b6b80;margin-left:auto">${s.pending_token_side||'?'}</span>
      </div>
      <div class="s15-kv">
        <div class="k">Цена</div><div class="v">$${s.pending_price?.toFixed(3)||'—'}</div>
        <div class="k">Qty</div><div class="v">${qty}</div>
        <div class="k">Fill</div><div class="v">${matched.toFixed(2)} / ${qty} <span style="color:#6b6b80">(${matchPct.toFixed(0)}%)</span></div>
        <div class="k">ID</div><div class="v" style="font-family:ui-monospace,monospace;font-size:9px">${(s.pending_order_id||'').slice(0,12)}…</div>
      </div>
      <div class="s15-progress" title="Fill progress"><span style="width:${matchPct}%"></span></div>
      <div style="font-size:9px;display:flex;justify-content:space-between;margin-top:3px;color:#6b6b80">
        <span>${elapsed.toFixed(0)}с / ${tmo}с</span>
        <span style="color:${tleft<5?'#ef5350':tleft<10?'#ffa726':'#888'}">${tleft.toFixed(0)}с до auto-cancel</span>
      </div>
      <div class="s15-mini-bar"><span style="width:${pct}%;background:${tleft<5?'#ef5350':tleft<10?'#ffa726':'#8b5cf6'}"></span></div>
    `;
}

function _renderScalp15Conditions(s, c) {
    const box = document.getElementById('s15-cond');
    if (!box) return;

    const rows = [];
    const iconOk = '<svg class="cond-ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="8.5"/><polyline points="6.5 10.2 9 12.5 13.8 7.8"/></svg>';
    const iconBad = '<svg class="cond-ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="8.5"/><line x1="7" y1="7" x2="13" y2="13"/><line x1="13" y1="7" x2="7" y2="13"/></svg>';
    const row = (ok, label, val) => rows.push(
        `<div class="row"><span class="${ok?'ok':'bad'}">${ok?iconOk:iconBad}<span class="lbl">${label}</span></span><span class="v">${val}</span></div>`
    );

    // Bot alive / enabled
    row(!!c.enabled, 'бот включён', c.enabled?'on':'off');

    // Session present
    row(!!s.current_slug, 'активная сессия', s.current_slug ? 'OK' : '—');

    // Warm-up
    const wOk = (s.session_elapsed||0) >= (c.start_after||0);
    row(wOk, 'warm-up', wOk ? 'OK' : `−${Math.max(0,(c.start_after||0)-(s.session_elapsed||0))}с`);

    // Not in cooldown (end of session)
    const eOk = (s.time_left||0) > (c.stop_before||0);
    row(eOk, 'не конец сессии', `${s.time_left||0}с`);

    // Vol regime
    row(s.vol_regime==='OK', 'волатильность OK', s.vol_regime||'?');

    // P_session side
    const pS = s.p_session;
    const sideOk = pS!=null && (pS>0.55 || pS<0.45);
    row(sideOk, 'P_sess даёт сторону', pS==null?'—':(pS*100).toFixed(1)+'%');

    // P_short confirm
    let pConf = null;
    if (pS!=null && s.p_short!=null) pConf = pS>=0.5 ? s.p_short : (1 - s.p_short);
    const pShOk = pConf!=null && pConf >= (c.p_entry||0.70);
    row(pShOk, `P_short ≥ ${(c.p_entry*100).toFixed(0)}%`, pConf==null?'—':(pConf*100).toFixed(1)+'%');

    // Edge
    let edge = null;
    if (pS!=null && s.current_up_mid && s.current_down_mid) {
        if (pS > 0.55) edge = pS - s.current_up_mid;
        else if (pS < 0.45) edge = (1-pS) - s.current_down_mid;
    }
    const edgeOk = edge!=null && edge >= (c.entry_edge||0.05);
    row(edgeOk, `edge ≥ ${((c.entry_edge||0)*100).toFixed(1)}%`, edge==null?'—':(edge*100).toFixed(2)+'%');

    // Cooldown
    const sinceLast = (s.session_elapsed||0) - (s.last_trade_tick||-999);
    const cdOk = sinceLast >= (c.cooldown||0);
    row(cdOk, `cooldown ${c.cooldown||0}с`, cdOk ? 'OK' : `${sinceLast}с`);

    // Session limit
    const limOk = (s.trades_in_session||0) < (c.max_trades_per_session||0);
    row(limOk, `лимит сессии ${c.max_trades_per_session||0}`, `${s.trades_in_session||0}`);

    // Day limits
    const dOk = (s.pnl_today||0) > -(c.max_loss_per_day||0);
    row(dOk, `day loss ≥ -$${c.max_loss_per_day||0}`, `$${(s.pnl_today||0).toFixed(2)}`);
    const tOk = (s.trades_today||0) < (c.max_trades_per_day||0);
    row(tOk, `day trades < ${c.max_trades_per_day||0}`, `${s.trades_today||0}`);

    // Already in position / pending
    const free = !s.position_side && !s.pending_order_id;
    row(free, 'нет открытой позиции / pending', s.pending_order_id?'pending':s.position_side?'open':'—');

    box.innerHTML = rows.join('');
}

function _renderScalp15MakerStats(trades) {
    const box = document.getElementById('s15-maker-stats');
    if (!box) return;
    const live = trades.filter(t => !t.paper);

    box.classList.remove('empty');
    if (live.length === 0) {
        box.classList.add('empty');
        box.textContent = 'Нет live-сделок';
        return;
    }

    const submittedBuy  = live.filter(t => t.order_id || t.status==='cancelled' || t.status==='settled' || t.status==='open' || t.status==='pending_fill' || t.status==='error').length;
    const filledBuy     = live.filter(t => t.filled_qty || t.status==='open' || t.status==='settled').length;
    const cancelledBuy  = live.filter(t => t.status==='cancelled').length;
    const errorBuy      = live.filter(t => t.status==='error').length;

    const withSellSub   = live.filter(t => t.sell_order_id).length;
    const sellFilled    = live.filter(t => t.sell_filled).length;
    const sellCancelled = live.filter(t => t.sell_cancel_reason).length;

    const pct = (n, d) => d>0 ? `${Math.round(n/d*100)}%` : '—';
    const tile = (lbl, val, cls) => `<div class="mm"><span class="mml">${lbl}</span><span class="mmv ${cls||''}">${val}</span></div>`;

    const buyClass  = (submittedBuy>0 && filledBuy===submittedBuy) ? 'green' : (filledBuy===0 && submittedBuy>0 ? 'red' : '');
    const sellClass = (withSellSub>0 && sellFilled===withSellSub) ? 'green' : (sellFilled===0 && withSellSub>0 ? 'red' : '');
    const cancels   = cancelledBuy + sellCancelled;
    const cancelCls = cancels>0 ? 'red' : 'dim';
    const errCls    = errorBuy>0 ? 'red' : 'dim';

    box.innerHTML = (
        tile('BUY fill',  submittedBuy>0 ? `${filledBuy}/${submittedBuy} · ${pct(filledBuy, submittedBuy)}` : '—', buyClass) +
        tile('SELL fill', withSellSub>0  ? `${sellFilled}/${withSellSub} · ${pct(sellFilled, withSellSub)}` : '—', sellClass) +
        tile('Cancels',   String(cancels), cancelCls) +
        tile('Errors',    String(errorBuy), errCls)
    );
}

function _renderScalp15Trades(trades, c) {
    const body = document.getElementById('s15-trades-body');
    const title = document.getElementById('s15-trades-title');
    const syncEl = document.getElementById('s15-trades-sync');
    if (!body) return;

    const filt = scalp15TradesFilter;
    let list = trades.slice();
    if (filt === 'settled')   list = list.filter(t => t.status==='settled');
    if (filt === 'open')      list = list.filter(t => t.status==='open' || t.status==='pending_fill');
    if (filt === 'pending')   list = list.filter(t => t.status==='pending_fill');
    if (filt === 'cancelled') list = list.filter(t => t.status==='cancelled');
    if (filt === 'error')     list = list.filter(t => t.status==='error');

    if (title) title.textContent = `Round-trips (${list.length}/${trades.length})`;

    // Portfolio sync header summary
    const tokMap = _scalp15PortfolioTokenMap();
    const openLive = trades.filter(t => !t.paper && (t.status==='open' || t.status==='pending_fill'));
    let matched = 0, unmatched = 0;
    openLive.forEach(t => {
        const tid = t.token_id ? String(t.token_id) : null;
        if (tid && tokMap.has(tid) && (tokMap.get(tid).size||0) > 0) matched++; else unmatched++;
    });
    if (syncEl) {
        if (scalp15Portfolio == null) {
            syncEl.innerHTML = '<span class="s15-sync-tag nosync">загрузка…</span>';
        } else if (openLive.length === 0) {
            syncEl.innerHTML = `<span class="s15-sync-tag sync">OK (нет открытых live)</span>`;
        } else {
            const cls = unmatched === 0 ? 'sync' : 'nosync';
            syncEl.innerHTML = `<span class="s15-sync-tag ${cls}">${matched}/${openLive.length} в синке</span>`;
        }
    }

    if (list.length === 0) {
        body.innerHTML = '<div class="dim" style="padding:14px;text-align:center">Пусто</div>';
        return;
    }

    const badge = (txt, bg, col) => `<span class="s15-chip" style="background:${bg};color:${col}">${txt}</span>`;
    const statusChip = (t) => {
        const st = t.status || '—';
        if (st==='settled')      return badge('settled',  'rgba(76,175,80,0.18)',  '#4caf50');
        if (st==='open')         return badge('open',     'rgba(79,195,247,0.18)', '#4fc3f7');
        if (st==='pending_fill') return badge('pending',  'rgba(255,167,38,0.18)', '#ffa726');
        if (st==='cancelled')    return badge('cancel',   'rgba(150,150,150,0.18)','#aaa');
        if (st==='abandoned')    return badge('abandon',  'rgba(200,150,60,0.18)', '#c89645');
        if (st==='error')        return badge('error',    'rgba(239,83,80,0.18)',  '#ef5350');
        return badge(st, 'rgba(150,150,150,0.18)', '#aaa');
    };

    // Pre-compute the set of token_ids "owned" by currently open/pending
    // live round-trips. A cancelled row on the same token_id should NOT
    // show "PM висит" if a later open trade already explains the balance —
    // that's the normal pattern of "BUY maker cancel → higher price → BUY
    // filled": all three rows share one token_id.
    const liveOpenTokens = new Set(
        trades
            .filter(t => !t.paper && (t.status === 'open' || t.status === 'pending_fill') && t.token_id)
            .map(t => String(t.token_id))
    );

    // Per-row Polymarket sync:
    //   - For paper trades: just "P" tag, no sync cell
    //   - For live OPEN/PENDING trades: show actual on-chain size vs expected qty + mark + unrealized
    //   - For live SETTLED/CANCELLED/ERROR: dim — nothing to sync
    const syncCell = (t) => {
        if (t.paper) return `<span class="s15-sync-tag paper">paper</span>`;
        const tid = t.token_id ? String(t.token_id) : null;
        const pm = tid ? tokMap.get(tid) : null;
        const expectSize = (t.filled_qty != null ? t.filled_qty : (t.qty||0));
        const isOpen = (t.status === 'open' || t.status === 'pending_fill');
        if (!isOpen) {
            // For closed trades, nothing should remain on-chain — UNLESS
            // another live round-trip on the same token is currently open
            // (then the PM balance belongs to that row, not this one).
            if (pm && pm.size > 0.01 && !liveOpenTokens.has(tid)) {
                return `<span class="s15-sync-tag nosync" title="Polymarket ${pm.size.toFixed(2)} шт. ещё висит">PM ${pm.size.toFixed(2)} висит</span>`;
            }
            return `<span class="dim" style="font-size:9px">—</span>`;
        }
        if (!pm || pm.size < 0.01) {
            return `<span class="s15-sync-tag nosync" title="Ожидаем ${expectSize} шт., на Polymarket пусто">нет на PM</span>`;
        }
        const ok = Math.abs(pm.size - expectSize) < 0.5;
        const unr = (pm.cur && pm.avg) ? (pm.cur - pm.avg) * pm.size : null;
        const unrTxt = unr==null ? '' :
            ` <span class="${unr>=0?'green':'red'}" style="font-size:9px">${unr>=0?'+':''}$${unr.toFixed(2)}</span>`;
        return `<span class="s15-sync-tag ${ok?'sync':'nosync'}" title="PM size=${pm.size.toFixed(2)}, avg=$${pm.avg.toFixed(3)}, cur=$${pm.cur.toFixed(3)}">PM ${pm.size.toFixed(2)}@$${pm.cur.toFixed(3)}</span>${unrTxt}`;
    };

    const rows = list.map(t => {
        const sideCol = t.side==='Up' ? '#4caf50' : '#ef5350';
        const pnlPct = t.pnl_pct==null ? '—' : `<span class="${t.pnl_pct>0?'green':'red'}">${(t.pnl_pct>0?'+':'')+(t.pnl_pct*100).toFixed(2)}%</span>`;
        const pnl = t.pnl==null ? '—' : `<span class="${t.pnl>0?'win':t.pnl<0?'loss':'dim'}">${t.pnl>0?'+':''}$${t.pnl.toFixed(3)}</span>`;
        const reason = t.exit_reason || t.cancel_reason || t.error || '';
        const live = t.paper ? badge('P','rgba(255,167,38,0.18)','#ffa726') : badge('L','rgba(139,92,246,0.18)','#8b5cf6');
        const filledMark = t.partial_fill ? ' ⚠' : '';
        const qtyCell = (t.filled_qty!=null && t.qty && t.filled_qty !== t.qty)
            ? `${t.filled_qty.toFixed(2)}/<span class="dim">${t.qty}</span>`
            : (t.qty != null ? t.qty : '—');
        return `<tr>
          <td class="dim" style="white-space:nowrap">${t.entered_at?new Date(t.entered_at*1000).toLocaleTimeString('ru-RU'):'—'}</td>
          <td>${live}</td>
          <td>${statusChip(t)}</td>
          <td><span style="color:${sideCol};font-weight:600">${t.side||'—'}</span></td>
          <td>${qtyCell}</td>
          <td>$${t.entry_price?.toFixed(3)||'—'}${filledMark}</td>
          <td>${t.exit_price?('$'+t.exit_price.toFixed(3)):'—'}</td>
          <td>${pnlPct}</td>
          <td>${pnl}</td>
          <td>${syncCell(t)}</td>
          <td class="dim" style="font-size:10px;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${reason.replace(/"/g,'&quot;')}">${reason}</td>
        </tr>`;
    }).join('');

    body.innerHTML = `<div style="max-height:380px;overflow:auto">
      <table style="width:100%">
        <tr>
          <th>Время</th><th>M</th><th>Статус</th><th>Side</th><th>Qty</th><th>BUY @</th><th>SELL @</th><th>Δ%</th><th>PnL</th><th>Sync PM</th><th>Причина</th>
        </tr>${rows}
      </table>
    </div>`;
}

function scalp15SetFilter(f) {
    scalp15TradesFilter = f;
    document.querySelectorAll('.s15-trades-tools button').forEach(b => {
        b.classList.toggle('active', b.dataset.f === f);
    });
    if (scalp15LastData) _renderScalp15Trades(scalp15LastData.recent_trades || [], scalp15LastData.config || {});
}

// ------------- Portfolio -------------
// NOTE: no separate portfolio table anymore — data is used in:
//   (1) metrics strip (USDC/Equity)
//   (2) round-trips sync column (match bot trade to actual Polymarket holding)
function _updateScalp15Portfolio() {
    // Re-render trades + metrics when portfolio arrives, so sync column updates
    if (scalp15LastData) {
        const s = scalp15LastData.state || {};
        const c = scalp15LastData.config || {};
        _renderScalp15Trades(scalp15LastData.recent_trades || [], c);
        // Refresh usdc/equity tiles (values rendered in _updateScalp15Panel)
        const pf = scalp15Portfolio || {};
        const setHtml = (id, v) => { const n = document.getElementById(id); if (n) n.innerHTML = v; };
        const usdc = pf.usdc_balance;
        setHtml('s15-usdc', usdc==null ? '<span class="dim">—</span>' : `$${usdc.toFixed(2)}`);
        const equity = (pf.total!=null) ? pf.total : (usdc!=null ? usdc : null);
        setHtml('s15-equity', equity==null ? '<span class="dim">—</span>' : `$${equity.toFixed(2)}`);
    }
}

// Build a map token_id -> polymarket position size (sum across outcomes),
// used to show sync status for each round-trip row.
function _scalp15PortfolioTokenMap() {
    const pf = scalp15Portfolio || {};
    const map = new Map();  // token_id -> {size, avgPrice, curPrice, value}
    const pos = pf.btc_positions || [];
    pos.forEach(p => {
        const tid = p.asset || p.token_id || p.tokenId;
        if (!tid) return;
        map.set(String(tid), {
            size: p.size || 0,
            avg: p.avgPrice || 0,
            cur: p.curPrice || 0,
            value: p.currentValue || 0,
            outcome: p.outcome || null,
        });
    });
    return map;
}

// Polymarket-style chart header (Price To Beat / Current / window)
function _renderScalp15ChartHead(s, c) {
    const target = s.current_btc_open;
    const cur = s.current_btc;
    const setText = (id, v) => { const n = document.getElementById(id); if (n) n.textContent = v; };
    const setHtml = (id, v) => { const n = document.getElementById(id); if (n) n.innerHTML = v; };

    setText('s15-pm-target', target ? `$${Number(target).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}` : '—');
    setText('s15-pm-current', cur ? `$${Number(cur).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}` : '—');

    const dEl = document.getElementById('s15-pm-delta');
    if (dEl) {
        if (target && cur) {
            const d = cur - target;
            const up = d >= 0;
            dEl.style.display = 'inline-flex';
            dEl.className = 'pm-delta ' + (up ? 'up' : 'down');
            dEl.textContent = `${up?'▲':'▼'} $${Math.abs(d).toFixed(2)}`;
        } else {
            dEl.style.display = 'none';
        }
    }
    // BTC up mid as implied probability
    const upMid = s.current_up_mid;
    setText('s15-pm-meta', upMid!=null ? `UP mid ${(upMid*100).toFixed(1)}% · DOWN mid ${(((1-(s.current_up_mid||0))*100)).toFixed(1)}%` : '—');

    // Window timing
    if (s.current_slug) {
        const elapsed = s.session_elapsed || 0;
        const left = s.time_left || 0;
        const mm = (sec) => `${String(Math.floor(sec/60)).padStart(2,'0')}:${String(sec%60).padStart(2,'0')}`;
        setText('s15-pm-window', `${s.current_slug.replace('btc-updown-','')} · elapsed ${mm(elapsed)} · left ${mm(left)}`);
    } else {
        setText('s15-pm-window', 'Ожидание сессии');
    }
}

// ------------- Session chart (Polymarket-style) -------------
// Single BTC area series (orange), dashed horizontal line at session open ("Price To Beat").
let s15TargetLine = null;
function _drawScalp15Chart() {
    const cont = document.getElementById('s15-chart');
    const empty = document.getElementById('s15-chart-empty');
    if (!cont) return;
    const sess = scalp15SessionCache;
    if (!sess || typeof LightweightCharts === 'undefined') {
        if (empty) empty.style.display='flex';
        return;
    }
    const ticks = sess.ticks || [];
    if (!ticks.length) { if (empty) empty.style.display='flex'; return; }
    if (empty) empty.style.display='none';

    // (Re)create chart if slug changed
    if (!s15Chart || s15ChartSlug !== sess.slug || !cont.querySelector('canvas')) {
        _disposeS15Chart();
        cont.innerHTML = '';
        s15ChartSlug = sess.slug;
        try {
            s15Chart = LightweightCharts.createChart(cont, {
                width: cont.clientWidth || 800,
                height: 260,
                layout: { background: {type:'solid', color:'#0f0f17'}, textColor:'#6b6b80', fontSize:10 },
                grid: { vertLines: {color:'rgba(255,255,255,0.03)'}, horzLines: {color:'rgba(255,255,255,0.04)'} },
                rightPriceScale: { borderColor:'rgba(255,255,255,0.05)', scaleMargins:{top:0.1,bottom:0.1} },
                // Left scale shows option mid (0..1) — overlaid option positions
                leftPriceScale:  { visible:true, borderColor:'rgba(255,255,255,0.05)', scaleMargins:{top:0.1,bottom:0.1} },
                timeScale: { borderColor:'rgba(255,255,255,0.05)', timeVisible:true, secondsVisible:false },
                crosshair: { mode: 0 },
            });
            // BTC area (orange) — right scale
            s15BtcSeries = s15Chart.addAreaSeries({
                priceScaleId: 'right',
                topColor:'rgba(255,167,38,0.28)', bottomColor:'rgba(255,167,38,0)',
                lineColor:'#ffa726', lineWidth:2,
                priceLineVisible:false,
                lastValueVisible:true,
                priceFormat:{type:'price',precision:2,minMove:0.01},
                title:'BTC',
            });
            // UP option mid (green) — left scale
            s15UpSeries = s15Chart.addLineSeries({
                priceScaleId: 'left',
                color:'#4caf50', lineWidth:1,
                priceLineVisible:false,
                lastValueVisible:true,
                priceFormat:{type:'price',precision:3,minMove:0.001},
                title:'UP',
            });
            // DOWN option mid (red) — left scale
            s15DownSeries = s15Chart.addLineSeries({
                priceScaleId: 'left',
                color:'#ef5350', lineWidth:1,
                priceLineVisible:false,
                lastValueVisible:true,
                priceFormat:{type:'price',precision:3,minMove:0.001},
                title:'DOWN',
            });
            if (window.ResizeObserver) {
                s15ChartResizeObs = new ResizeObserver(() => {
                    if (s15Chart && cont.isConnected) { try { s15Chart.applyOptions({width: cont.clientWidth}); } catch(e){} }
                });
                s15ChartResizeObs.observe(cont);
            }
        } catch(e) { console.error('s15 chart err', e); _disposeS15Chart(); return; }
    }

    // Build data: dedupe + sort by ts
    const btc = [], up = [], down = [];
    const seen = new Set();
    ticks.forEach(t => {
        const ts = t.ts; if (!ts || seen.has(ts)) return; seen.add(ts);
        if (t.btc!=null)      btc.push({time:ts, value:t.btc});
        if (t.up_mid!=null)   up.push({time:ts, value:t.up_mid});
        if (t.down_mid!=null) down.push({time:ts, value:t.down_mid});
    });
    btc.sort((a,b) => a.time - b.time);
    up.sort((a,b) => a.time - b.time);
    down.sort((a,b) => a.time - b.time);
    if (btc.length)  s15BtcSeries.setData(btc);
    if (up.length   && s15UpSeries)   s15UpSeries.setData(up);
    if (down.length && s15DownSeries) s15DownSeries.setData(down);

    // Dashed target line = session BTC open ("Price To Beat")
    const target = scalp15LastData?.state?.current_btc_open || (btc.length ? btc[0].value : null);
    if (s15BtcSeries && target) {
        try {
            if (s15TargetLine) s15BtcSeries.removePriceLine(s15TargetLine);
        } catch(e){}
        try {
            s15TargetLine = s15BtcSeries.createPriceLine({
                price: target,
                color: '#7a7a8a',
                lineWidth: 1,
                lineStyle: LightweightCharts.LineStyle.Dashed,
                axisLabelVisible: true,
                title: 'Target',
            });
        } catch(e){}
    }

    // Markers from our trades — split UP/DOWN onto their respective option series
    const td = scalp15LastData?.recent_trades || [];
    const myTrades = td.filter(t => t.slug === sess.slug);
    const upMk = [], downMk = [];
    myTrades.forEach(t => {
        if (!t.entered_at) return;
        const col = t.side==='Up' ? '#4caf50' : '#ef5350';
        const entryMk = {
            time: Math.floor(t.entered_at),
            position: 'inBar',
            color: col,
            shape: t.side==='Up' ? 'arrowUp' : 'arrowDown',
            text: `BUY $${(t.entry_price||0).toFixed(3)} ${t.paper?'P':'L'}`,
        };
        (t.side==='Up' ? upMk : downMk).push(entryMk);
        if (t.exit_price && t.exited_at) {
            const exitMk = {
                time: Math.floor(t.exited_at),
                position: 'inBar',
                color: (t.pnl||0)>=0 ? '#4caf50' : '#ef5350',
                shape: 'circle',
                text: `SELL $${t.exit_price.toFixed(3)} ${(t.pnl_pct>0?'+':'')+((t.pnl_pct||0)*100).toFixed(1)}%`,
            };
            (t.side==='Up' ? upMk : downMk).push(exitMk);
        }
    });
    upMk.sort((a,b)=>a.time-b.time);
    downMk.sort((a,b)=>a.time-b.time);
    if (s15UpSeries)   { try { s15UpSeries.setMarkers(upMk); } catch(e){} }
    if (s15DownSeries) { try { s15DownSeries.setMarkers(downMk); } catch(e){} }

    // Entry / TP / SL horizontal price lines on the active option series for open position
    const state = scalp15LastData?.state || {};
    const cfg   = scalp15LastData?.config || {};
    // Clear any prior pos lines
    if (s15PosLines && s15PosLines.length) {
        s15PosLines.forEach(({series, line}) => { try { series.removePriceLine(line); } catch(e){} });
    }
    s15PosLines = [];
    if (state.position_side && state.position_entry_price != null) {
        const series = state.position_side === 'Up' ? s15UpSeries : s15DownSeries;
        if (series) {
            const tp = cfg.exit_profit || 0.03;
            const sl = cfg.stop_loss  || -0.08;
            const entry = state.position_entry_price;
            const tpPrice = Math.min(0.99, Math.max(0.01, entry * (1 + tp)));
            const slPrice = Math.min(0.99, Math.max(0.01, entry * (1 + sl)));
            const addLine = (price, color, style, title) => {
                try {
                    const l = series.createPriceLine({
                        price, color, lineWidth: 1,
                        lineStyle: style, axisLabelVisible: true, title,
                    });
                    s15PosLines.push({series, line: l});
                } catch(e){}
            };
            addLine(entry,   state.position_side==='Up'?'#4caf50':'#ef5350', LightweightCharts.LineStyle.Solid,  'Entry');
            addLine(tpPrice, '#4caf50', LightweightCharts.LineStyle.Dashed, 'TP');
            addLine(slPrice, '#ef5350', LightweightCharts.LineStyle.Dashed, 'SL');
        }
    }
}
let s15PosLines = [];

function _disposeS15Chart() {
    if (s15ChartResizeObs) { try { s15ChartResizeObs.disconnect(); } catch(e){} s15ChartResizeObs = null; }
    if (s15Chart) { try { s15Chart.remove(); } catch(e){} s15Chart = null; }
    s15UpSeries = null; s15DownSeries = null; s15BtcSeries = null; s15ChartSlug = null; s15TargetLine = null;
    s15PosLines = [];
}

// ------------- Actions -------------
function _renderScalper15m_LEGACY_UNUSED(el, data) {
    const s = data.state || {};
    const c = data.config || {};
    const trades = data.recent_trades || [];
    const portfolio = data.portfolio || {};
    const isPaper = c.paper_mode;
    const isEnabled = c.enabled;
    const modeColor = isPaper ? '#ffa726' : '#8b5cf6';
    const modeText = isPaper ? 'PAPER' : 'LIVE 15M';
    const hbAge = s.last_heartbeat ? Math.floor(Date.now()/1000 - s.last_heartbeat) : 999;
    const botAlive = hbAge < 5;
    const fmtPct = v => v==null?'—':(v*100).toFixed(1)+'%';

    const posHtml = s.position_side ? `
        <div class="card highlight" style="border-color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">
            <h3 style="color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">ОТКРЫТАЯ ПОЗИЦИЯ</h3>
            <div class="grid-4">
                <div class="stat-box"><div class="value" style="color:${s.position_side==='Up'?'#4caf50':'#ef5350'}">${s.position_side}</div><div class="label">Сторона</div></div>
                <div class="stat-box"><div class="value">$${s.position_entry_price?.toFixed(3)}</div><div class="label">Вход</div></div>
                <div class="stat-box"><div class="value">$${s.position_current_mid?.toFixed(3)||'—'}</div><div class="label">Текущая</div></div>
                <div class="stat-box"><div class="value ${(s.position_unrealized_pct||0)>0?'green':'red'}">${s.position_unrealized_pct!=null?((s.position_unrealized_pct>0?'+':'')+(s.position_unrealized_pct*100).toFixed(1)+'%'):'—'}</div><div class="label">Unrealized</div></div>
            </div>
        </div>` : '';

    el.innerHTML = `
        <div class="card highlight" style="border-color:${isEnabled?'#4caf50':'#555'}">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
                <div>
                    <h3 style="margin:0;font-size:14px;color:#8b5cf6">SCALPER 15M — маркет 15-минутных бинарных опционов BTC</h3>
                    <div style="font-size:22px;font-weight:700;margin-top:4px">
                        ${botAlive ? `<span class="${isEnabled?'green':'dim'}">${isEnabled?'● АКТИВЕН':'○ ВЫКЛЮЧЕН'}</span>` : '<span class="red">● НЕ ОТВЕЧАЕТ</span>'}
                        <span class="badge" style="background:${modeColor}20;color:${modeColor};margin-left:8px;font-size:12px;padding:4px 10px">${modeText}</span>
                    </div>
                    <div class="dim" style="font-size:11px;margin-top:4px">${s.last_action || 'idle'} · HB ${hbAge}с · vol: ${s.vol_regime||'?'}</div>
                </div>
                <div style="display:flex;gap:8px">
                    <button onclick="toggleScalper15m()" style="background:${isEnabled?'#ef5350':'#4caf50'};color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">${isEnabled?'⏸ СТОП':'▶ СТАРТ'}</button>
                    ${isPaper?'<button onclick="scalper15mGoLive()" style="background:#8b5cf6;color:#fff;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">⚠ GO LIVE</button>':'<button onclick="scalper15mGoPaper()" style="background:#ffa726;color:#0a0a0f;border:none;padding:9px 18px;border-radius:6px;font-weight:700;cursor:pointer;font-size:13px">↩ PAPER</button>'}
                </div>
            </div>
        </div>

        <div class="card highlight" style="border-color:#8b5cf6">
            <div style="display:flex;justify-content:space-between;align-items:center">
                <h3 style="color:#8b5cf6;margin:0">ПОРТФЕЛЬ POLYMARKET</h3>
                <button onclick="refreshPortfolio()" style="background:#8b5cf6;color:#fff;border:none;padding:5px 12px;border-radius:4px;cursor:pointer;font-size:11px;font-weight:600">Обновить баланс</button>
            </div>
            <div class="grid-4">
                <div class="stat-box"><div class="value" style="color:#8b5cf6">$${portfolio.usdc_balance!=null?portfolio.usdc_balance.toFixed(2):'—'}</div><div class="label">USDC</div></div>
                <div class="stat-box"><div class="value">$${portfolio.portfolio_value!=null?portfolio.portfolio_value.toFixed(2):'—'}</div><div class="label">Позиции</div></div>
                <div class="stat-box"><div class="value">$${portfolio.total!=null?portfolio.total.toFixed(2):'—'}</div><div class="label">Всего</div></div>
                <div class="stat-box"><div class="value">${portfolio.positions_count||0}</div><div class="label">Открыто</div></div>
            </div>
        </div>

        <div class="card">
            <h3>Параметры скальпера 15M</h3>
            <div class="controls">
                <label>Entry edge: <input id="s15-edge" type="number" step="0.01" min="0" max="0.5" value="${c.entry_edge||0.05}" style="width:70px" onchange="saveScalper15mConfig()"></label>
                <label>P entry: <input id="s15-pentry" type="number" step="0.01" min="0.5" max="0.95" value="${c.p_entry||0.7}" style="width:70px" onchange="saveScalper15mConfig()"></label>
                <label>Take profit: <input id="s15-tp" type="number" step="0.005" min="0.005" max="0.2" value="${c.exit_profit||0.03}" style="width:70px" onchange="saveScalper15mConfig()"></label>
                <label>Stop loss: <input id="s15-sl" type="number" step="0.01" min="-0.5" max="0" value="${c.stop_loss||-0.08}" style="width:70px" onchange="saveScalper15mConfig()"></label>
                <label>P exit: <input id="s15-pexit" type="number" step="0.01" min="0.2" max="0.5" value="${c.p_exit||0.4}" style="width:70px" onchange="saveScalper15mConfig()"></label>
            </div>
            <div class="controls">
                <label>Bid offset: <input id="s15-bido" type="number" step="0.01" min="0" max="0.1" value="${c.bid_offset||0.01}" style="width:70px" onchange="saveScalper15mConfig()"></label>
                <label>Ask offset: <input id="s15-asko" type="number" step="0.01" min="0" max="0.1" value="${c.ask_offset||0.01}" style="width:70px" onchange="saveScalper15mConfig()"></label>
                <label>Start after: <input id="s15-start" type="number" step="5" min="0" max="600" value="${c.start_after||60}" style="width:70px" onchange="saveScalper15mConfig()">с</label>
                <label>Stop before: <input id="s15-stop" type="number" step="1" min="1" max="120" value="${c.stop_before||10}" style="width:70px" onchange="saveScalper15mConfig()">с</label>
                <label>Cooldown: <input id="s15-cd" type="number" step="1" min="1" max="120" value="${c.cooldown||15}" style="width:70px" onchange="saveScalper15mConfig()">с</label>
                <label>Max/сессия: <input id="s15-maxt" type="number" step="1" min="1" max="50" value="${c.max_trades_per_session||20}" style="width:70px" onchange="saveScalper15mConfig()"></label>
            </div>
            <div class="controls">
                <label>λ EWMA: <input id="s15-lambda" type="number" step="0.01" min="0.8" max="0.99" value="${c.ewma_lambda||0.94}" style="width:70px" onchange="saveScalper15mConfig()"></label>
                <label>Шеров: <input id="s15-shares" type="number" min="1" max="1000" value="${c.trade_size||5}" style="width:70px" onchange="saveScalper15mConfig()"></label>
                <label>Капитал: $<input id="s15-cap" type="number" min="10" max="10000" value="${c.capital||50}" style="width:80px" onchange="saveScalper15mConfig()"></label>
                <label>Max loss/день: $<input id="s15-maxloss" type="number" min="1" max="10000" value="${c.max_loss_per_day||10}" style="width:80px" onchange="saveScalper15mConfig()"></label>
                <label>Max сделок/день: <input id="s15-maxtrd" type="number" min="10" max="2000" value="${c.max_trades_per_day||200}" style="width:80px" onchange="saveScalper15mConfig()"></label>
            </div>
        </div>

        ${posHtml}

        <div class="grid-6">
            <div class="card"><div class="stat-box"><div class="value" style="font-size:18px">${fmtPct(s.p_session)}</div><div class="label">P_sess</div></div></div>
            <div class="card"><div class="stat-box"><div class="value" style="font-size:18px">${fmtPct(s.p_short)}</div><div class="label">P_short</div></div></div>
            <div class="card"><div class="stat-box"><div class="value green" style="font-size:18px">${s.current_up_mid?'$'+s.current_up_mid.toFixed(3):'—'}</div><div class="label">UP</div></div></div>
            <div class="card"><div class="stat-box"><div class="value red" style="font-size:18px">${s.current_down_mid?'$'+s.current_down_mid.toFixed(3):'—'}</div><div class="label">DOWN</div></div></div>
            <div class="card"><div class="stat-box"><div class="value" style="font-size:18px">${s.trades_in_session||0}/${c.max_trades_per_session||20}</div><div class="label">В сессии</div></div></div>
            <div class="card"><div class="stat-box"><div class="value blue" style="font-size:18px">${s.time_left||0}с</div><div class="label">Осталось</div></div></div>
        </div>

        <div class="grid-4">
            <div class="card"><div class="stat-box"><div class="value" style="color:${modeColor}">$${(s.bank||0).toFixed(2)}</div><div class="label">Банк</div></div></div>
            <div class="card"><div class="stat-box"><div class="value ${(s.pnl_today||0)>0?'green':(s.pnl_today||0)<0?'red':''}">${(s.pnl_today||0)>0?'+':''}$${(s.pnl_today||0).toFixed(2)}</div><div class="label">P&L сегодня</div></div></div>
            <div class="card"><div class="stat-box"><div class="value">${s.wins||0}/${s.losses||0}</div><div class="label">W / L</div></div></div>
            <div class="card"><div class="stat-box"><div class="value ${(s.total_pnl||0)>0?'green':(s.total_pnl||0)<0?'red':''}">${(s.total_pnl||0)>0?'+':''}$${(s.total_pnl||0).toFixed(2)}</div><div class="label">P&L всего</div></div></div>
        </div>

        ${(() => {
            const m = calcRoiSharpe(trades, c.capital||50);
            return '<div class="grid-2"><div class="card"><div class="stat-box"><div class="value '+(m.roi>0?'green':m.roi<0?'red':'')+'">'+(m.roi>0?'+':'')+m.roi.toFixed(2)+'%</div><div class="label">ROI</div></div></div><div class="card"><div class="stat-box"><div class="value '+(m.sharpe>0.15?'green':m.sharpe<0?'red':'')+'">'+ m.sharpe.toFixed(3)+'</div><div class="label">Sharpe</div></div></div></div>';
        })()}

        <div class="card">
            <h3>Round-trips (${trades.length})</h3>
            ${trades.length===0?'<div class="dim" style="padding:16px;text-align:center">Пока пусто</div>':'<div style="max-height:400px;overflow-y:auto"><table><tr><th>Время</th><th>M</th><th>Сторона</th><th>Вход</th><th>Выход</th><th>Δ%</th><th>P&L</th></tr>'+trades.map(t=>'<tr><td class="dim">'+new Date(t.entered_at*1000).toLocaleTimeString('ru-RU')+'</td><td><span class="badge" style="background:'+(t.paper?'rgba(255,167,38,0.2);color:#ffa726':'rgba(139,92,246,0.2);color:#8b5cf6')+'">'+(t.paper?'P':'L')+'</span></td><td><span class="badge '+((t.side||'').toLowerCase())+'">'+(t.side||'—')+'</span></td><td>$'+(t.entry_price?.toFixed(3)||'—')+'</td><td>'+(t.exit_price?'$'+t.exit_price.toFixed(3):'—')+'</td><td class="'+((t.pnl_pct||0)>0?'green':'red')+'">'+(t.pnl_pct!=null?((t.pnl_pct>0?'+':'')+(t.pnl_pct*100).toFixed(1)+'%'):'—')+'</td><td class="'+((t.pnl||0)>0?'win':(t.pnl||0)<0?'loss':'dim')+'">'+(t.pnl!=null?((t.pnl>0?'+':'')+'$'+t.pnl.toFixed(3)):'—')+'</td></tr>').join('')+'</table></div>'}
        </div>
    `;
}

async function toggleScalper15m() {
    await fetch('/api/scalper_15m/toggle', {method:'POST'});
    setTimeout(loadScalper15m, 200);
}

function _num(id) { const n = document.getElementById(id); return n ? +n.value : undefined; }

async function saveScalper15mConfig() {
    const cfg = {
        entry_edge:        _num('s15-edge'),
        p_entry:           _num('s15-pentry'),
        exit_profit:       _num('s15-tp'),
        stop_loss:         _num('s15-sl'),
        p_exit:            _num('s15-pexit'),
        bid_offset:        _num('s15-bido'),
        ask_offset:        _num('s15-asko'),
        start_after:       _num('s15-start'),
        stop_before:       _num('s15-stop'),
        cooldown:          _num('s15-cd'),
        max_trades_per_session: _num('s15-maxt'),
        ewma_lambda:       _num('s15-lambda'),
        fill_timeout:      _num('s15-ftmo'),
        fill_poll_interval:_num('s15-fpoll'),
        min_sigma_ann:     _num('s15-smin'),
        max_sigma_ann:     _num('s15-smax'),
        sizing_mode:       (document.getElementById('s15-size-mode')?.value) || undefined,
        trade_size:        _num('s15-shares'),
        kelly_fraction:    (function(){ const e=document.getElementById('s15-kelly'); return e?parseFloat(e.value):undefined; })(),
    };
    // Filter undefined (inputs that aren't mounted)
    Object.keys(cfg).forEach(k => cfg[k] === undefined && delete cfg[k]);
    await fetch('/api/scalper_15m/config', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(cfg)});
}

async function scalp15ToggleMode() {
    if (scalp15LastData?.config?.paper_mode) {
        return scalper15mGoLive();
    } else {
        return scalper15mGoPaper();
    }
}

async function scalper15mGoLive() {
    if (!confirm('⚠ SCALPER 15M LIVE — реальные ордера на Polymarket. Продолжить?')) return;
    const r = await fetch('/api/scalper_15m/live', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({})});
    const d = await r.json();
    if (d.ok) { scalp15Built = false; /* rebuild for LIVE colors */ } else { alert('Ошибка: '+(d.error||'')); }
    setTimeout(loadScalper15m, 200);
}
async function scalper15mGoPaper() {
    if (!confirm('Вернуть Scalper 15M в PAPER?')) return;
    await fetch('/api/scalper_15m/paper', {method:'POST'});
    scalp15Built = false;
    setTimeout(loadScalper15m, 200);
}

async function scalp15CancelPending() {
    if (!scalp15LastData?.state?.pending_order_id) {
        alert('Нет активного pending-ордера'); return;
    }
    if (!confirm('Отменить текущий maker-ордер?')) return;
    await fetch('/api/scalper_15m/cancel_pending', {method:'POST'});
}
async function scalp15ForceClose() {
    if (!scalp15LastData?.state?.position_side) {
        alert('Нет открытой позиции'); return;
    }
    if (!confirm('Принудительно закрыть позицию (агрессивная цена, почти гарантированный fill)?')) return;
    await fetch('/api/scalper_15m/force_close', {method:'POST'});
}
async function scalp15ResetSession() {
    if (!confirm('Обнулить счётчики сделок в текущей сессии? Это позволит боту снова входить, если был достигнут лимит.')) return;
    await fetch('/api/scalper_15m/reset_session', {method:'POST'});
}

// ============================================================
// LIVE SESSION (DEPRECATED — replaced by Bot tab)
// ============================================================
let liveTimer = null;

async function loadLive() {
    const el = document.getElementById('panel-live');
    el.innerHTML = '<div class="loading">Загрузка live-данных...</div>';
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }

    const refresh = async () => {
        try {
            // Force no-cache by query string
            const ss = await fetchJSON('/api/sessions?_t=' + Date.now());
            const active15 = ss.filter(s => !s.outcome && s.market_type === '15m').pop();
            const active5 = ss.filter(s => !s.outcome && s.market_type === '5m').pop();

            // Fetch detail for each active
            const [d15, d5] = await Promise.all([
                active15 ? fetchJSON(`/api/sessions/${active15.slug}?_t=${Date.now()}`) : null,
                active5 ? fetchJSON(`/api/sessions/${active5.slug}?_t=${Date.now()}`) : null,
            ]);

            renderLiveDual(el, d15, d5);
        } catch(e) {
            console.error('Live refresh error:', e);
            if (!document.querySelector('#panel-live.active')) {
                clearInterval(liveTimer);
                liveTimer = null;
            }
        }
    };

    await refresh();
    // Refresh every 2 seconds while on this panel
    liveTimer = setInterval(() => {
        if (document.querySelector('#panel-live.active')) refresh();
        else { clearInterval(liveTimer); liveTimer = null; }
    }, 2000);
}

function renderLiveDual(el, d15, d5) {
    if (!d15 && !d5) {
        el.innerHTML = '<div class="no-data"><h3>Нет активных сессий</h3><p>Коллектор ждёт начала следующего окна 15М/5М</p></div>';
        return;
    }

    const renderSession = (s, color, label) => {
        if (!s) return `<div class="card"><div class="no-data" style="padding:20px"><h3>${label}: ожидание</h3></div></div>`;

        const ticks = s.ticks || [];
        const last = ticks[ticks.length - 1] || {};
        const dur = s.ts_end - s.ts_start;
        const elapsed = ticks.length;
        const remaining = Math.max(0, dur - elapsed);
        const pct = Math.min(100, elapsed / dur * 100);

        // Current BTC price trend (last 10 ticks)
        const recent = ticks.slice(-10);
        const btcTrend = recent.length >= 2 ? (recent[recent.length-1].btc - recent[0].btc) : 0;
        const trendArrow = btcTrend > 0 ? '↗' : btcTrend < 0 ? '↘' : '→';
        const trendColor = btcTrend > 0 ? 'green' : btcTrend < 0 ? 'red' : 'dim';

        // Delta color
        const delta = last.btc_delta_pct || 0;
        const deltaClass = delta > 0.02 ? 'green' : delta < -0.02 ? 'red' : '';
        const deltaSign = delta > 0 ? '+' : '';

        // Leader
        const upMid = last.up_mid || 0;
        const downMid = last.down_mid || 0;
        const leader = upMid > downMid ? 'UP' : 'DOWN';
        const leaderColor = upMid > downMid ? '#4caf50' : '#ef5350';
        const leaderPct = (Math.max(upMid, downMid) * 100).toFixed(1);

        // Countdown format
        const mm = Math.floor(remaining / 60);
        const ss = remaining % 60;
        const timeLeft = `${mm}:${String(ss).padStart(2,'0')}`;

        // Stale detector — if last tick ts is far in past, show warning
        const now = Math.floor(Date.now() / 1000);
        const lastTs = last.ts || 0;
        const staleness = now - lastTs;
        const isStale = staleness > 5;

        return `
        <div class="card" style="border-color:${color};background:linear-gradient(135deg,#16161f,${color}10)">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
                <h3 style="color:${color};margin:0">${label} · ${s.slug.replace('btc-updown-','')}</h3>
                <div style="font-size:22px;font-weight:700;color:${color};font-variant-numeric:tabular-nums">${timeLeft}</div>
            </div>
            <div class="progress-bar" style="margin-bottom:12px"><div class="fill" style="width:${pct}%;background:${color}"></div></div>

            <div class="grid-3" style="margin-bottom:10px">
                <div class="stat-box">
                    <div class="value ${isStale?'red':''}" style="font-size:22px;font-variant-numeric:tabular-nums">$${last.btc ? last.btc.toFixed(0) : '—'}</div>
                    <div class="label">BTC <span class="${trendColor}">${trendArrow}</span> ${isStale ? '(stale '+staleness+'s)' : ''}</div>
                </div>
                <div class="stat-box">
                    <div class="value ${deltaClass}" style="font-size:22px">${deltaSign}${delta.toFixed(4)}%</div>
                    <div class="label">Дельта от открытия</div>
                    <div class="sub">open: $${s.btc_open ? s.btc_open.toFixed(0) : '—'}</div>
                </div>
                <div class="stat-box">
                    <div class="value" style="font-size:22px;color:${leaderColor}">${leader} ${leaderPct}%</div>
                    <div class="label">Лидер</div>
                    <div class="sub">тиков: ${elapsed}/${dur}</div>
                </div>
            </div>

            <div class="grid-2" style="margin-bottom:10px">
                <div style="background:rgba(76,175,80,0.1);padding:8px;border-radius:6px">
                    <div style="display:flex;justify-content:space-between;align-items:baseline">
                        <span class="green" style="font-size:14px;font-weight:600">UP</span>
                        <span class="green" style="font-size:20px;font-weight:700;font-variant-numeric:tabular-nums">${last.up_mid ? last.up_mid.toFixed(3) : '—'}</span>
                    </div>
                    <div style="font-size:10px;color:#888;margin-top:2px">маржа: ${last.up_mid ? ((1-last.up_mid)*100).toFixed(1)+'%' : '—'}</div>
                </div>
                <div style="background:rgba(239,83,80,0.1);padding:8px;border-radius:6px">
                    <div style="display:flex;justify-content:space-between;align-items:baseline">
                        <span class="red" style="font-size:14px;font-weight:600">DOWN</span>
                        <span class="red" style="font-size:20px;font-weight:700;font-variant-numeric:tabular-nums">${last.down_mid ? last.down_mid.toFixed(3) : '—'}</span>
                    </div>
                    <div style="font-size:10px;color:#888;margin-top:2px">маржа: ${last.down_mid ? ((1-last.down_mid)*100).toFixed(1)+'%' : '—'}</div>
                </div>
            </div>

            <canvas id="live-chart-${s.market_type}" height="140"></canvas>
        </div>`;
    };

    el.innerHTML = `
        <div class="grid-2">
            ${renderSession(d15, '#4fc3f7', '15М')}
            ${renderSession(d5, '#ffa726', '5М')}
        </div>
        <div class="dim" style="text-align:center;font-size:11px;margin-top:8px">Автообновление каждые 2 секунды</div>
        ${methodologyCard('live')}
    `;

    if (d15) drawLiveMini('live-chart-15m', d15.ticks || [], '#4fc3f7');
    if (d5) drawLiveMini('live-chart-5m', d5.ticks || [], '#ffa726');
}

function drawLiveMini(canvasId, ticks, color) {
    const canvas = document.getElementById(canvasId);
    if (!canvas || !ticks.length) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 130; canvas.width = W; canvas.height = H;
    const pad = {top:10, right:45, bottom:18, left:45};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    // Two y-axes: BTC (left), token prices (right 0..1)
    const btcVals = ticks.map(t=>t.btc).filter(Boolean);
    if (!btcVals.length) return;
    const btcMin = Math.min(...btcVals);
    const btcMax = Math.max(...btcVals);
    const btcRange = (btcMax - btcMin) || 1;

    // BTC area fill
    const lastBtc = btcVals[btcVals.length-1];
    const firstBtc = btcVals[0];
    const btcUp = lastBtc >= firstBtc;
    ctx.fillStyle = btcUp ? 'rgba(76,175,80,0.08)' : 'rgba(239,83,80,0.08)';
    ctx.beginPath();
    ticks.forEach((t,i) => {
        if (!t.btc) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-(t.btc-btcMin)/btcRange)*ch;
        i===0 ? ctx.moveTo(x,y) : ctx.lineTo(x,y);
    });
    ctx.lineTo(pad.left+cw, pad.top+ch);
    ctx.lineTo(pad.left, pad.top+ch);
    ctx.closePath(); ctx.fill();

    // BTC line
    ctx.strokeStyle = btcUp ? '#4caf50' : '#ef5350';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ticks.forEach((t,i) => {
        if (!t.btc) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-(t.btc-btcMin)/btcRange)*ch;
        i===0 ? ctx.moveTo(x,y) : ctx.lineTo(x,y);
    });
    ctx.stroke();

    // Up token line (right axis 0..1)
    ctx.strokeStyle = '#4caf50'; ctx.lineWidth = 1; ctx.globalAlpha = 0.7;
    ctx.beginPath();
    let started = false;
    ticks.forEach((t,i) => {
        if (t.up_mid == null) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-t.up_mid)*ch;
        !started ? (ctx.moveTo(x,y), started=true) : ctx.lineTo(x,y);
    });
    ctx.stroke();
    ctx.globalAlpha = 1;

    // Labels
    ctx.fillStyle = '#666'; ctx.font = '9px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('$'+btcMax.toFixed(0), pad.left-3, pad.top+7);
    ctx.fillText('$'+btcMin.toFixed(0), pad.left-3, pad.top+ch);
    ctx.textAlign = 'left'; ctx.fillStyle = '#4caf50';
    ctx.fillText('1.0', pad.left+cw+3, pad.top+7);
    ctx.fillText('0.0', pad.left+cw+3, pad.top+ch);
}

function renderLive(el, s) {
    const ticks = s.ticks || [];
    const last = ticks[ticks.length - 1] || {};
    const dur = s.ts_end - s.ts_start;
    const rem = Math.max(0, dur - ticks.length);
    const pct = Math.min(100, ticks.length / dur * 100);

    el.innerHTML = `
        <div class="grid-6">
            <div class="card"><div class="stat-box">
                <div class="value blue" style="font-size:16px">${s.slug.replace('btc-updown-','')}</div>
                <div class="label">Рынок</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value">$${last.btc?.toLocaleString('ru-RU') || '...'}</div>
                <div class="label">BTC</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value ${(last.btc_delta_pct||0) > 0 ? 'green' : (last.btc_delta_pct||0) < 0 ? 'red' : ''}">${last.btc_delta_pct != null ? (last.btc_delta_pct > 0 ? '+' : '') + last.btc_delta_pct.toFixed(4) + '%' : '...'}</div>
                <div class="label">Дельта</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value green">${last.up_mid?.toFixed(3) || '—'}</div>
                <div class="label">Up mid</div>
                <div class="sub">bid ${last.up_bid?.toFixed(3)||'?'} / ask ${last.up_ask?.toFixed(3)||'?'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value red">${last.down_mid?.toFixed(3) || '—'}</div>
                <div class="label">Down mid</div>
                <div class="sub">bid ${last.down_bid?.toFixed(3)||'?'} / ask ${last.down_ask?.toFixed(3)||'?'}</div>
            </div></div>
            <div class="card"><div class="stat-box">
                <div class="value">${s.outcome ? s.outcome : rem + 'с'}</div>
                <div class="label">${s.outcome ? 'Исход' : 'Осталось'}</div>
                <div class="progress-bar"><div class="fill blue" style="width:${pct}%"></div></div>
            </div></div>
        </div>
        <div class="grid-2">
            <div class="card">
                <h3>Цена BTC (${ticks.length} тиков)</h3>
                <canvas id="live-btc" height="220"></canvas>
            </div>
            <div class="card">
                <h3>Токены Up / Down (midpoint)</h3>
                <canvas id="live-tokens" height="220"></canvas>
            </div>
        </div>
        <div class="card">
            <h3>Спред Up / Down</h3>
            <canvas id="live-spread" height="150"></canvas>
        </div>
    `;
    drawBTCChart(ticks);
    drawTokenChart(ticks);
    drawSpreadChart(ticks);
}

function drawBTCChart(ticks) {
    const canvas = document.getElementById('live-btc');
    if (!canvas || !ticks.length) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 220; canvas.width = W; canvas.height = H;
    const pad = {top:15, right:50, bottom:25, left:55};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    const prices = ticks.map(t=>t.btc).filter(Boolean);
    if (!prices.length) return;
    const mn = Math.min(...prices), mx = Math.max(...prices);
    const range = mx - mn || 1;

    // Fill
    ctx.fillStyle = prices[prices.length-1] >= prices[0] ? 'rgba(76,175,80,0.08)' : 'rgba(239,83,80,0.08)';
    ctx.beginPath();
    ticks.forEach((t,i) => {
        if (!t.btc) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-(t.btc-mn)/range)*ch;
        i===0 ? ctx.moveTo(x,y) : ctx.lineTo(x,y);
    });
    ctx.lineTo(pad.left + cw, pad.top + ch);
    ctx.lineTo(pad.left, pad.top + ch);
    ctx.closePath(); ctx.fill();

    // Line
    ctx.strokeStyle = prices[prices.length-1] >= prices[0] ? '#4caf50' : '#ef5350';
    ctx.lineWidth = 1.5; ctx.beginPath();
    ticks.forEach((t,i) => {
        if (!t.btc) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-(t.btc-mn)/range)*ch;
        i===0 ? ctx.moveTo(x,y) : ctx.lineTo(x,y);
    });
    ctx.stroke();

    // Open price line
    const openY = pad.top + (1-(prices[0]-mn)/range)*ch;
    ctx.strokeStyle = '#555'; ctx.lineWidth = 1; ctx.setLineDash([3,3]);
    ctx.beginPath(); ctx.moveTo(pad.left, openY); ctx.lineTo(pad.left+cw, openY); ctx.stroke();
    ctx.setLineDash([]);

    // Labels
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('$'+mx.toFixed(0), pad.left-4, pad.top+10);
    ctx.fillText('$'+mn.toFixed(0), pad.left-4, H-pad.bottom);
    ctx.textAlign = 'left';
    ctx.fillText('$'+prices[prices.length-1].toFixed(2), pad.left+cw+4, pad.top + (1-(prices[prices.length-1]-mn)/range)*ch+4);
}

function drawTokenChart(ticks) {
    const canvas = document.getElementById('live-tokens');
    if (!canvas || !ticks.length) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 220; canvas.width = W; canvas.height = H;
    const pad = {top:15, right:50, bottom:25, left:40};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    // 50% line
    const y50 = pad.top + 0.5 * ch;
    ctx.strokeStyle = '#333'; ctx.lineWidth = 1; ctx.setLineDash([3,3]);
    ctx.beginPath(); ctx.moveTo(pad.left, y50); ctx.lineTo(pad.left+cw, y50); ctx.stroke();
    ctx.setLineDash([]);

    // Up
    ctx.strokeStyle = '#4caf50'; ctx.lineWidth = 1.5; ctx.beginPath();
    let s = false;
    ticks.forEach((t,i) => {
        if (t.up_mid == null) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-t.up_mid)*ch;
        !s ? (ctx.moveTo(x,y), s=true) : ctx.lineTo(x,y);
    }); ctx.stroke();

    // Down
    ctx.strokeStyle = '#ef5350'; ctx.lineWidth = 1.5; ctx.beginPath();
    s = false;
    ticks.forEach((t,i) => {
        if (t.down_mid == null) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-t.down_mid)*ch;
        !s ? (ctx.moveTo(x,y), s=true) : ctx.lineTo(x,y);
    }); ctx.stroke();

    // Labels
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText('1.00', pad.left-4, pad.top+4);
    ctx.fillText('0.50', pad.left-4, y50+4);
    ctx.fillText('0.00', pad.left-4, H-pad.bottom);

    const lastUp = ticks.filter(t=>t.up_mid!=null).pop();
    const lastDn = ticks.filter(t=>t.down_mid!=null).pop();
    ctx.textAlign = 'left';
    if (lastUp) { ctx.fillStyle='#4caf50'; ctx.fillText('Up '+lastUp.up_mid.toFixed(3), pad.left+cw+4, pad.top+(1-lastUp.up_mid)*ch+4); }
    if (lastDn) { ctx.fillStyle='#ef5350'; ctx.fillText('Dn '+lastDn.down_mid.toFixed(3), pad.left+cw+4, pad.top+(1-lastDn.down_mid)*ch+4); }
}

function drawSpreadChart(ticks) {
    const canvas = document.getElementById('live-spread');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 140; canvas.width = W; canvas.height = H;
    const pad = {top:15, right:50, bottom:20, left:40};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    const spreads_up = ticks.map(t=>t.spread_up).filter(v=>v!=null);
    const spreads_dn = ticks.map(t=>t.spread_down).filter(v=>v!=null);
    const all = [...spreads_up, ...spreads_dn];
    if (!all.length) return;
    const mx = Math.max(...all, 0.01);

    // Up spread
    ctx.strokeStyle = '#4caf50'; ctx.lineWidth = 1; ctx.beginPath();
    let s = false;
    ticks.forEach((t,i) => {
        if (t.spread_up == null) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-t.spread_up/mx)*ch;
        !s ? (ctx.moveTo(x,y), s=true) : ctx.lineTo(x,y);
    }); ctx.stroke();

    // Down spread
    ctx.strokeStyle = '#ef5350'; ctx.lineWidth = 1; ctx.beginPath();
    s = false;
    ticks.forEach((t,i) => {
        if (t.spread_down == null) return;
        const x = pad.left + (i/ticks.length)*cw;
        const y = pad.top + (1-t.spread_down/mx)*ch;
        !s ? (ctx.moveTo(x,y), s=true) : ctx.lineTo(x,y);
    }); ctx.stroke();

    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText(mx.toFixed(3), pad.left-4, pad.top+4);
    ctx.fillText('0', pad.left-4, H-pad.bottom);
}

// ============================================================
// SNIPER-АНАЛИЗ (v3 — optimum finder, extended timings)
// ============================================================
async function loadSniper() {
    const el = document.getElementById('panel-sniper');
    el.innerHTML = '<div class="loading">Анализ стратегии (T-5с...T-90с)...</div>';
    try {
        const deep = await fetchJSON('/api/sniper/deep');
        if (!deep.analysis?.length) { el.innerHTML = '<div class="no-data"><h3>Мало данных</h3></div>'; return; }

        // Get rows with min_delta=0 (all signals), sorted by T-offset
        const byT = deep.analysis.filter(r => r.min_delta === 0).sort((a,b) => a.t_offset - b.t_offset);
        if (!byT.length) { el.innerHTML = '<div class="no-data">Нет данных по T-offset</div>'; return; }

        // Calculate optimum score = margin * winrate for each T-offset
        byT.forEach(r => {
            r.margin = +((1 - r.avg_entry) * 100).toFixed(1);
            r.opt_score = +(r.margin * r.win_rate / 100).toFixed(1);
        });

        // Find optimum
        const optimum = byT.reduce((a,b) => (a.opt_score||0) > (b.opt_score||0) ? a : b);
        const profitableT = byT.filter(r => r.ev_maker_share > 0);
        const breakeven = byT.find(r => r.ev_maker_share >= 0 && r.t_offset >= 60) || byT.find(r => r.ev_maker_share >= 0);

        let verdict, vClass;
        if (profitableT.length > 0) {
            const best = profitableT.reduce((a,b) => a.ev_maker_share > b.ev_maker_share ? a : b);
            verdict = `Оптимальный вход: T-${optimum.t_offset}с (${(optimum.t_offset/60).toFixed(1)} мин до конца). Маржа ${optimum.margin}% * точность ${optimum.win_rate}% = максимальный Score ${optimum.opt_score}. Прибыльные глубины (Maker): ${profitableT.map(r=>'T-'+r.t_offset+'с').join(', ')}.`;
            vClass = 'green';
        } else {
            verdict = `Все глубины убыточны при текущих данных (${deep.total_sessions} сессий). Ближе к безубытку: T-${breakeven ? breakeven.t_offset + 'с' : '?'}. Нужно больше данных или вход раньше (T>120с) для достаточной маржи.`;
            vClass = 'red';
        }

        el.innerHTML = `
            <div class="card highlight">
                <h3>Анализ Sniper-стратегии (${deep.total_sessions} сессий, T-5с...T-90с)</h3>
                <p class="${vClass}" style="font-size:14px;padding:6px 0">${verdict}</p>
                <p class="dim" style="font-size:12px;margin-top:4px">Sniper = покупаем токен победной стороны за T секунд до конца 15-мин окна. Дилемма: рано = дешевле токен (маржа), но ниже точность. Поздно = точнее, но маржи нет.</p>
            </div>

            <div class="grid-4">
                <div class="card"><div class="stat-box">
                    <div class="value blue">T-${optimum.t_offset}с</div>
                    <div class="label">Оптимум (Score)</div>
                    <div class="sub">${(optimum.t_offset/60).toFixed(1)} мин до конца</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value">${optimum.win_rate}%</div>
                    <div class="label">Точность</div>
                    <div class="sub">${optimum.wins}/${optimum.n} сделок</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value">${optimum.margin}%</div>
                    <div class="label">Маржа</div>
                    <div class="sub">вход $${optimum.avg_entry.toFixed(3)}</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value ${optimum.ev_maker_share>0?'green':'red'}">${optimum.ev_maker_share>0?'+':''}${(optimum.ev_maker_share*100).toFixed(1)}ц</div>
                    <div class="label">EV Maker/шер</div>
                    <div class="sub">Taker: ${(optimum.ev_taker_share*100).toFixed(1)}ц</div>
                </div></div>
            </div>

            <div class="card">
                <h3>Траектории цен токенов по всем сессиям</h3>
                <div class="controls" style="margin-bottom:8px">
                    <label>Рынок: <select id="spread-market" onchange="loadSpreadChart()">
                        <option value="5m">5М</option>
                        <option value="15m">15М</option>
                    </select></label>
                    <label>Показать: <select id="spread-side" onchange="loadSpreadChart()">
                        <option value="winner">Победный токен</option>
                        <option value="up">UP токен</option>
                        <option value="down">DOWN токен</option>
                    </select></label>
                </div>
                <canvas id="sniper-spread" height="320"></canvas>
                <p class="dim" style="font-size:11px;margin-top:6px">Каждая линия — отдельная сессия. Зелёные = Up-исход, красные = Down. Видно разброс цен токенов к концу окна.</p>
            </div>

            <div class="card">
                <h3>Вероятность удержания направления при сильном движении</h3>
                <div class="controls" style="margin-bottom:8px">
                    <label>Рынок: <select id="rev-market" onchange="loadReversalChart()">
                        <option value="5m">5М</option>
                        <option value="15m">15М</option>
                    </select></label>
                </div>
                <p class="dim" style="font-size:12px;margin-bottom:10px">
                    <b>Как читать:</b> если BTC на момент X% окна сдвинулся на дельту ∈ [lo, hi], с какой вероятностью направление сохранится до конца?
                    Зелёный >90% = тренд крайне вероятно удержится, можно безопасно входить уже на этом checkpoint.
                </p>
                <div id="reversal-heatmap-wrap"></div>
            </div>

            <div class="card">
                <h3>Рекомендация по раннему входу (динамический T-offset)</h3>
                <p class="dim" style="font-size:12px;margin-bottom:10px">
                    Для каждой дельта-группы показывает минимальный checkpoint, где P(удержания) ≥ 95%.
                    Это означает: уже в этот момент окна можно ставить с вероятностью успеха 95%+.
                </p>
                <div id="reversal-recs"></div>
            </div>

            <div class="card">
                <h3>Поиск оптимума: Маржа x Точность x EV</h3>
                <canvas id="sniper-optimum" height="320"></canvas>
            </div>

            <div class="grid-2">
                <div class="card">
                    <h3>EV по глубине (центы/шер)</h3>
                    <canvas id="deep-ev-chart" height="250"></canvas>
                </div>
                <div class="card">
                    <h3>Компоненты: точность + маржа + Score</h3>
                    <canvas id="sniper-components" height="250"></canvas>
                </div>
            </div>

            <div class="card">
                <h3>Таблица по T-offset (все сигналы)</h3>
                <table>
                    <tr><th>T-offset, с</th><th>Время, мин</th><th>N, шт</th><th>Точность, %</th><th>Ср.цена, $</th><th>Маржа, %</th><th>Score</th><th>EV Maker, ц</th><th>EV Taker, ц</th><th>Kelly, %</th></tr>
                    ${byT.map(r => {
                        const isOpt = r.t_offset === optimum.t_offset;
                        return `<tr style="${isOpt?'background:rgba(76,175,80,0.1);font-weight:600':''}${r.ev_maker_share>0?'':''}">
                            <td>${isOpt?'>>> ':''}T-${r.t_offset}с${isOpt?' <<<':''}</td>
                            <td>${(r.t_offset/60).toFixed(1)} мин</td>
                            <td>${r.n}</td>
                            <td class="${r.win_rate>=90?'green':r.win_rate<80?'red':''}">${r.win_rate}%</td>
                            <td>$${r.avg_entry.toFixed(3)}</td>
                            <td class="${r.margin>10?'green':r.margin<3?'red':''}">${r.margin}%</td>
                            <td style="color:${r.opt_score>10?'#4caf50':r.opt_score>5?'#ffd54f':'#ef5350'}">${r.opt_score}</td>
                            <td class="${r.ev_maker_share>0?'win':'loss'}">${(r.ev_maker_share*100).toFixed(2)}ц</td>
                            <td class="${r.ev_taker_share>0?'win':'loss'}">${(r.ev_taker_share*100).toFixed(2)}ц</td>
                            <td>${r.kelly_pct}%</td>
                        </tr>`;
                    }).join('')}
                </table>
            </div>
            ${methodologyCard('sniper')}
        `;

        drawOptimumChart(byT, optimum);
        drawDeepEV(byT);
        drawComponentsChart(byT, optimum);
        loadSpreadChart();
        loadReversalChart();
    } catch(e) { el.innerHTML = `<div class="no-data">Ошибка: ${e.message}</div>`; }
}

async function loadReversalChart() {
    const mkt = document.getElementById('rev-market')?.value || '5m';
    try {
        const data = await fetchJSON('/api/sniper/reversal?type=' + mkt);
        renderReversalHeatmap(data);
        renderReversalRecs(data);
    } catch(e) { console.error('reversal load', e); }
}

function renderReversalHeatmap(data) {
    const wrap = document.getElementById('reversal-heatmap-wrap');
    if (!wrap) return;
    const cps = data.checkpoints_pct || [];
    const buckets = data.delta_buckets || [];
    const cells = data.cells || [];

    // Build table: rows = checkpoints (by time), cols = delta buckets
    let html = `<div style="overflow-x:auto"><table style="font-size:11px">`;
    html += `<tr><th style="text-align:left">% окна</th>`;
    buckets.forEach(b => {
        html += `<th style="text-align:center">${(b.lo*100).toFixed(1)}-${(b.hi*100).toFixed(1)}%</th>`;
    });
    html += `</tr>`;

    cells.forEach((row, i) => {
        const cpPct = Math.round(cps[i]*100);
        html += `<tr><td><b>${cpPct}%</b> <span class="dim">(${cpPct===80?'4/5 мин':cpPct===60?'3/5':''})</span></td>`;
        row.forEach(cell => {
            if (cell.n === 0) {
                html += `<td style="background:#1a1a24;color:#444;text-align:center">—</td>`;
            } else {
                const p = cell.p_hold;
                let bg;
                if (p >= 0.95) bg = '#1b5e20';
                else if (p >= 0.90) bg = '#2e7d32';
                else if (p >= 0.80) bg = '#4caf50';
                else if (p >= 0.65) bg = '#8bc34a';
                else if (p >= 0.50) bg = '#ffd54f';
                else if (p >= 0.35) bg = '#ff9800';
                else bg = '#ef5350';
                const txt = (p*100).toFixed(0)+'%';
                const n = cell.n;
                html += `<td style="background:${bg};color:#fff;text-align:center;padding:6px 4px" title="n=${n}, held=${cell.held}, reversed=${cell.reversed}, avg_entry=$${cell.avg_entry||'?'}">${txt}<br><span style="font-size:9px;opacity:0.8">n=${n}</span></td>`;
            }
        });
        html += `</tr>`;
    });
    html += `</table></div>`;
    html += `<p class="dim" style="font-size:10px;margin-top:6px">Ячейка: P(направление удержится). Зелёный ≥90%, жёлтый ~50%, красный <35%. Hover показывает детали.</p>`;
    wrap.innerHTML = html;
}

function renderReversalRecs(data) {
    const wrap = document.getElementById('reversal-recs');
    if (!wrap) return;
    const cps = data.checkpoints_pct || [];
    const buckets = data.delta_buckets || [];
    const cells = data.cells || [];

    // For each delta bucket, find earliest checkpoint where p_hold >= 0.95 with n >= 3
    const recs = buckets.map((b, bi) => {
        let earliestCp = null;
        let earliestIdx = -1;
        for (let ci = 0; ci < cps.length; ci++) {
            const cell = cells[ci][bi];
            if (cell && cell.n >= 3 && cell.p_hold != null && cell.p_hold >= 0.95) {
                earliestCp = cps[ci];
                earliestIdx = ci;
                break;
            }
        }
        // Also collect best row (max p_hold)
        let bestP = -1, bestCp = null, bestCell = null;
        for (let ci = 0; ci < cps.length; ci++) {
            const cell = cells[ci][bi];
            if (cell && cell.n >= 2 && cell.p_hold != null && cell.p_hold > bestP) {
                bestP = cell.p_hold;
                bestCp = cps[ci];
                bestCell = cell;
            }
        }
        return {bucket: b, earliestCp, earliestIdx, bestP, bestCp, bestCell};
    });

    let html = `<table><tr>
        <th>Дельта BTC</th>
        <th>Earliest 95%+ checkpoint</th>
        <th>Best P(hold)</th>
        <th>N</th>
        <th>Ср. цена входа</th>
        <th>Рекомендация</th>
    </tr>`;
    recs.forEach(r => {
        const bRange = `${(r.bucket.lo*100).toFixed(1)}-${(r.bucket.hi*100).toFixed(1)}%`;
        if (!r.bestCell || r.bestCell.n < 2) {
            html += `<tr><td>${bRange}</td><td colspan="5" class="dim">нет данных</td></tr>`;
            return;
        }
        const cpText = r.earliestCp ? `${Math.round(r.earliestCp*100)}% окна` : '—';
        const bestText = r.bestP >= 0.95 ? 'green' : r.bestP >= 0.80 ? 'yellow' : 'red';
        const avgP = r.bestCell.avg_entry;
        const margin = avgP ? ((1-avgP)*100).toFixed(1) : '?';
        let rec;
        if (r.earliestCp && r.earliestCp < 0.9) {
            rec = `<span class="green">✓ Входить на ${Math.round(r.earliestCp*100)}% окна. Маржа ${margin}%.</span>`;
        } else if (r.bestP >= 0.9) {
            rec = `<span class="yellow">⏱ Входить в конце (${Math.round(r.bestCp*100)}%), P=${(r.bestP*100).toFixed(0)}%.</span>`;
        } else {
            rec = `<span class="red">✗ Не рекомендуется — максимум P=${(r.bestP*100).toFixed(0)}%.</span>`;
        }
        html += `<tr>
            <td><b>${bRange}</b></td>
            <td>${cpText}</td>
            <td class="${bestText}">${(r.bestP*100).toFixed(0)}%</td>
            <td>${r.bestCell.n}</td>
            <td>$${avgP ? avgP.toFixed(3) : '?'} <span class="dim">(${margin}%)</span></td>
            <td style="font-size:11px">${rec}</td>
        </tr>`;
    });
    html += `</table>`;
    wrap.innerHTML = html;
}

async function loadSpreadChart() {
    const mkt = document.getElementById('spread-market')?.value || '5m';
    const side = document.getElementById('spread-side')?.value || 'winner';
    try {
        const data = await fetchJSON(`/api/sniper/spread?type=${mkt}&limit=80`);
        drawSpreadChart(data, side);
    } catch(e) { console.error('Spread load error:', e); }
}

function drawSpreadChart(data, side) {
    const canvas = document.getElementById('sniper-spread');
    if (!canvas || !data.trajectories || !data.trajectories.length) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 300; canvas.width = W; canvas.height = H;
    const pad = {top:25, right:30, bottom:35, left:55};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;
    const N = data.n_points;

    // Grid: 50% line
    const y50 = pad.top + 0.5 * ch;
    ctx.strokeStyle = '#2a2a3a'; ctx.lineWidth = 1; ctx.setLineDash([4,4]);
    ctx.beginPath(); ctx.moveTo(pad.left, y50); ctx.lineTo(pad.left+cw, y50); ctx.stroke();
    ctx.setLineDash([]);

    // Horizontal grid 25%/75%
    ctx.strokeStyle = '#1e1e2e';
    [0.25, 0.75].forEach(v => {
        const y = pad.top + (1-v)*ch;
        ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left+cw, y); ctx.stroke();
    });

    // Draw each trajectory
    data.trajectories.forEach(traj => {
        let values;
        let color;
        if (side === 'up') {
            values = traj.up_traj;
            color = traj.outcome === 'Up' ? 'rgba(76,175,80,0.4)' : 'rgba(239,83,80,0.25)';
        } else if (side === 'down') {
            values = traj.down_traj;
            color = traj.outcome === 'Down' ? 'rgba(76,175,80,0.4)' : 'rgba(239,83,80,0.25)';
        } else {
            // winner side
            values = traj.outcome === 'Up' ? traj.up_traj : traj.down_traj;
            color = traj.outcome === 'Up' ? 'rgba(76,175,80,0.35)' : 'rgba(239,83,80,0.35)';
        }

        ctx.strokeStyle = color; ctx.lineWidth = 1;
        ctx.beginPath();
        let first = true;
        values.forEach((v, i) => {
            if (v == null) return;
            const x = pad.left + (i/(N-1))*cw;
            const y = pad.top + (1-v)*ch;
            if (first) { ctx.moveTo(x,y); first = false; } else ctx.lineTo(x,y);
        });
        ctx.stroke();
    });

    // Draw median line (bold)
    const medianLine = [];
    for (let i = 0; i < N; i++) {
        const vals = data.trajectories.map(t => {
            if (side === 'up') return t.up_traj[i];
            if (side === 'down') return t.down_traj[i];
            return t.outcome === 'Up' ? t.up_traj[i] : t.down_traj[i];
        }).filter(v => v != null).sort((a,b) => a-b);
        if (vals.length) {
            medianLine.push(vals[Math.floor(vals.length/2)]);
        } else {
            medianLine.push(null);
        }
    }
    ctx.strokeStyle = '#ffd54f'; ctx.lineWidth = 3;
    ctx.beginPath();
    let first = true;
    medianLine.forEach((v, i) => {
        if (v == null) return;
        const x = pad.left + (i/(N-1))*cw;
        const y = pad.top + (1-v)*ch;
        if (first) { ctx.moveTo(x,y); first = false; } else ctx.lineTo(x,y);
    });
    ctx.stroke();

    // Y axis labels
    ctx.fillStyle = '#666'; ctx.font = '11px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('100¢', pad.left-5, pad.top+4);
    ctx.fillText('75¢', pad.left-5, pad.top+0.25*ch+4);
    ctx.fillText('50¢', pad.left-5, y50+4);
    ctx.fillText('25¢', pad.left-5, pad.top+0.75*ch+4);
    ctx.fillText('0¢', pad.left-5, pad.top+ch+4);

    // X axis: start / mid / end
    ctx.textAlign = 'center';
    ctx.fillText('Начало окна', pad.left+0.1*cw, H-12);
    ctx.fillText('Середина', pad.left+0.5*cw, H-12);
    ctx.fillText('Конец', pad.left+0.9*cw, H-12);

    // Legend
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(76,175,80,0.8)';
    ctx.fillRect(pad.left, 3, 14, 3);
    ctx.fillStyle = '#aaa'; ctx.font = '11px sans-serif';
    ctx.fillText('Up исход', pad.left+18, 10);
    ctx.fillStyle = 'rgba(239,83,80,0.8)';
    ctx.fillRect(pad.left+80, 3, 14, 3);
    ctx.fillStyle = '#aaa'; ctx.fillText('Down исход', pad.left+98, 10);
    ctx.fillStyle = '#ffd54f'; ctx.fillRect(pad.left+170, 3, 14, 3);
    ctx.fillStyle = '#aaa'; ctx.fillText('Медиана', pad.left+188, 10);
    ctx.fillStyle = '#888'; ctx.font = '10px sans-serif';
    ctx.fillText(`n=${data.trajectories.length} · ${data.market_type}`, pad.left+cw-100, 10);
}

function drawOptimumChart(data, optimum) {
    const canvas = document.getElementById('sniper-optimum');
    if (!canvas || !data.length) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 300; canvas.width = W; canvas.height = H;
    const pad = {top:30, right:60, bottom:50, left:55};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;
    const n = data.length;

    // Three lines: WR (blue), Margin (yellow), EV maker (green/red area)
    // Plus opt_score as bar opacity

    // Scales
    const maxMargin = Math.max(...data.map(d=>d.margin), 20);
    const evVals = data.map(d=>d.ev_maker_share*100);
    const maxEV = Math.max(...evVals, 5);
    const minEV = Math.min(...evVals, -5);
    const evRange = maxEV - minEV || 1;

    // Background: EV area fill
    const evY0 = pad.top + (1-(0-minEV)/evRange)*ch;
    data.forEach((d, i) => {
        const x = pad.left + (i/(n-1))*cw;
        const barW = cw/n * 0.8;
        const ev = d.ev_maker_share * 100;
        const y = pad.top + (1-(ev-minEV)/evRange)*ch;
        ctx.fillStyle = ev >= 0 ? 'rgba(76,175,80,0.15)' : 'rgba(239,83,80,0.1)';
        ctx.fillRect(x-barW/2, Math.min(evY0,y), barW, Math.abs(y-evY0));
        // EV value
        ctx.fillStyle = ev >= 0 ? '#4caf50' : '#ef5350';
        ctx.font = 'bold 10px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText((ev>=0?'+':'')+ev.toFixed(1)+'ц', x, ev>=0 ? y-4 : y+12);
    });

    // EV zero line
    ctx.strokeStyle = '#555'; ctx.lineWidth = 1; ctx.setLineDash([3,3]);
    ctx.beginPath(); ctx.moveTo(pad.left, evY0); ctx.lineTo(pad.left+cw, evY0); ctx.stroke();
    ctx.setLineDash([]);

    // Win Rate line (right axis: 50-100%)
    ctx.strokeStyle = '#4fc3f7'; ctx.lineWidth = 2.5;
    ctx.beginPath();
    data.forEach((d,i) => {
        const x = pad.left + (i/(n-1))*cw;
        const y = pad.top + (1-(d.win_rate-50)/50)*ch;
        i===0 ? ctx.moveTo(x,y) : ctx.lineTo(x,y);
    });
    ctx.stroke();
    // Dots
    data.forEach((d,i) => {
        const x = pad.left + (i/(n-1))*cw;
        const y = pad.top + (1-(d.win_rate-50)/50)*ch;
        ctx.fillStyle = '#4fc3f7';
        ctx.beginPath(); ctx.arc(x,y,4,0,Math.PI*2); ctx.fill();
        ctx.fillStyle = '#4fc3f7'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(d.win_rate+'%', x, y-8);
    });

    // Margin line (left axis: 0-maxMargin%)
    ctx.strokeStyle = '#ffd54f'; ctx.lineWidth = 2;
    ctx.beginPath();
    data.forEach((d,i) => {
        const x = pad.left + (i/(n-1))*cw;
        const y = pad.top + (1-d.margin/maxMargin)*ch;
        i===0 ? ctx.moveTo(x,y) : ctx.lineTo(x,y);
    });
    ctx.stroke();
    data.forEach((d,i) => {
        const x = pad.left + (i/(n-1))*cw;
        const y = pad.top + (1-d.margin/maxMargin)*ch;
        ctx.fillStyle = '#ffd54f';
        ctx.beginPath(); ctx.arc(x,y,3,0,Math.PI*2); ctx.fill();
        ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(d.margin+'%', x, y+14);
    });

    // Optimum marker
    const optI = data.findIndex(d => d.t_offset === optimum.t_offset);
    if (optI >= 0) {
        const x = pad.left + (optI/(n-1))*cw;
        ctx.strokeStyle = '#4caf50'; ctx.lineWidth = 2; ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top+ch); ctx.stroke();
        ctx.fillStyle = '#4caf50'; ctx.font = 'bold 12px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('ОПТИМУМ', x, pad.top-5);
    }

    // X labels
    ctx.fillStyle = '#aaa'; ctx.font = '11px sans-serif'; ctx.textAlign = 'center';
    data.forEach((d,i) => {
        const x = pad.left + (i/(n-1))*cw;
        ctx.fillText('T-'+d.t_offset+'с', x, H-25);
        ctx.fillStyle = '#666'; ctx.font = '9px sans-serif';
        ctx.fillText((d.t_offset/60).toFixed(1)+'м', x, H-12);
        ctx.fillStyle = '#aaa'; ctx.font = '11px sans-serif';
    });

    // Left Y axis: Margin
    ctx.fillStyle = '#ffd54f'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText(maxMargin.toFixed(0)+'%', pad.left-5, pad.top+8);
    ctx.fillText('0%', pad.left-5, pad.top+ch);
    ctx.fillText('Маржа', pad.left-5, pad.top-8);

    // Right Y axis: WR
    ctx.fillStyle = '#4fc3f7'; ctx.textAlign = 'left';
    ctx.fillText('100%', W-pad.right+5, pad.top+8);
    ctx.fillText('50%', W-pad.right+5, pad.top+ch);
    ctx.fillText('Точность', W-pad.right+5, pad.top-8);

    // Legend
    ctx.textAlign = 'left'; ctx.font = '11px sans-serif';
    const ly = pad.top;
    ctx.fillStyle = '#4fc3f7'; ctx.fillRect(pad.left+cw/2-80, ly-18, 12, 3); ctx.fillText('Точность', pad.left+cw/2-64, ly-14);
    ctx.fillStyle = '#ffd54f'; ctx.fillRect(pad.left+cw/2+10, ly-18, 12, 3); ctx.fillText('Маржа', pad.left+cw/2+26, ly-14);
    ctx.fillStyle = 'rgba(76,175,80,0.4)'; ctx.fillRect(pad.left+cw/2+80, ly-22, 12, 12); ctx.fillStyle='#aaa'; ctx.fillText('EV', pad.left+cw/2+96, ly-14);
}

function drawComponentsChart(data, optimum) {
    const canvas = document.getElementById('sniper-components');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 240; canvas.width = W; canvas.height = H;
    const pad = {top:25, right:20, bottom:35, left:45};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;
    const n = data.length;

    const maxScore = Math.max(...data.map(d=>d.opt_score||0), 1);

    // Score bars
    data.forEach((d, i) => {
        const x = pad.left + (i/(n-1))*cw;
        const barW = Math.min(30, cw/n*0.7);
        const score = d.opt_score || 0;
        const h = (score/maxScore) * ch;
        const isOpt = d.t_offset === optimum.t_offset;

        // Gradient bar
        const grad = ctx.createLinearGradient(0, pad.top+ch-h, 0, pad.top+ch);
        if (d.ev_maker_share > 0) {
            grad.addColorStop(0, isOpt ? '#4caf50' : '#2e7d32');
            grad.addColorStop(1, isOpt ? 'rgba(76,175,80,0.3)' : 'rgba(46,125,50,0.2)');
        } else {
            grad.addColorStop(0, '#555');
            grad.addColorStop(1, 'rgba(85,85,85,0.2)');
        }
        ctx.fillStyle = grad;
        ctx.fillRect(x-barW/2, pad.top+ch-h, barW, h);

        // Border for optimum
        if (isOpt) {
            ctx.strokeStyle = '#4caf50'; ctx.lineWidth = 2;
            ctx.strokeRect(x-barW/2, pad.top+ch-h, barW, h);
        }

        // Score label
        ctx.fillStyle = isOpt ? '#fff' : '#aaa';
        ctx.font = isOpt ? 'bold 11px sans-serif' : '10px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(score.toFixed(0), x, pad.top+ch-h-4);

        // X label
        ctx.fillStyle = '#888'; ctx.font = '10px sans-serif';
        ctx.fillText('T-'+d.t_offset, x, H-10);
    });

    // Y axis
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText(maxScore.toFixed(0), pad.left-5, pad.top+8);
    ctx.fillText('0', pad.left-5, pad.top+ch+4);

    // Title
    ctx.fillStyle = '#aaa'; ctx.font = '11px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('Score = Маржа% x Точность% (выше = лучше)', pad.left+cw/2, pad.top-8);
}

function drawDeepEV(data) {
    const canvas = document.getElementById('deep-ev-chart');
    if (!canvas || !data.length) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 250; canvas.width = W; canvas.height = H;
    const pad = {top:20, right:20, bottom:40, left:50};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    const vals = data.flatMap(d => [d.ev_taker_share*100, d.ev_maker_share*100]);
    const mx = Math.max(...vals, 3), mn = Math.min(...vals, -5);
    const range = mx - mn || 1;
    const barW = Math.min(25, cw / data.length / 3);
    const y0 = pad.top + (1 - (0-mn)/range) * ch;

    // Zero line
    ctx.strokeStyle = '#555'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.left, y0); ctx.lineTo(pad.left+cw, y0); ctx.stroke();

    data.forEach((d, i) => {
        const x = pad.left + (i + 0.5) / data.length * cw;
        const evT = d.ev_taker_share * 100;
        const evM = d.ev_maker_share * 100;

        // Taker
        const yt = pad.top + (1 - (evT-mn)/range) * ch;
        ctx.fillStyle = evT >= 0 ? '#4caf50' : 'rgba(239,83,80,0.6)';
        ctx.fillRect(x - barW - 1, Math.min(y0, yt), barW, Math.abs(yt - y0));
        // Value on bar
        ctx.fillStyle = '#aaa'; ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText(evT.toFixed(1), x - barW/2 - 1, evT >= 0 ? yt - 3 : yt + 10);

        // Maker
        const ym = pad.top + (1 - (evM-mn)/range) * ch;
        ctx.fillStyle = evM >= 0 ? '#4fc3f7' : 'rgba(239,83,80,0.3)';
        ctx.fillRect(x + 1, Math.min(y0, ym), barW, Math.abs(ym - y0));
        ctx.fillStyle = '#aaa';
        ctx.fillText(evM.toFixed(1), x + barW/2 + 1, evM >= 0 ? ym - 3 : ym + 10);

        // X label
        ctx.fillStyle = '#888'; ctx.font = '11px sans-serif';
        ctx.fillText('T-' + d.t_offset + 'с', x, H - 10);
        ctx.fillStyle = '#666'; ctx.font = '9px sans-serif';
        ctx.fillText('WR:' + d.win_rate + '%', x, H - 22);
    });

    // Y axis
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('0ц', pad.left-5, y0+3);
    ctx.fillText('+'+mx.toFixed(0)+'ц', pad.left-5, pad.top+10);
    if (mn < 0) ctx.fillText(mn.toFixed(0)+'ц', pad.left-5, H-pad.bottom-5);

    // Legend
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(239,83,80,0.6)'; ctx.fillRect(pad.left, 3, 10, 10);
    ctx.fillStyle = '#aaa'; ctx.fillText('Taker', pad.left+14, 12);
    ctx.fillStyle = '#4fc3f7'; ctx.fillRect(pad.left+65, 3, 10, 10);
    ctx.fillStyle = '#aaa'; ctx.fillText('Maker', pad.left+79, 12);
}

function drawPriceAcc(data) {
    const canvas = document.getElementById('deep-price-acc');
    if (!canvas || !data.length) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 250; canvas.width = W; canvas.height = H;
    const pad = {top:20, right:60, bottom:35, left:50};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    // Dual axis: left = price (0.5-1.0), right = accuracy (50%-100%)
    data.forEach((d, i) => {
        const x = pad.left + (i + 0.5) / data.length * cw;
        const barW = Math.min(30, cw / data.length * 0.6);

        // Price bar (left axis, 0.5-1.0 range)
        const priceNorm = (d.avg_entry - 0.5) / 0.5;
        const yPrice = pad.top + (1 - priceNorm) * ch;
        ctx.fillStyle = 'rgba(255,213,79,0.5)';
        ctx.fillRect(x - barW/2, yPrice, barW, pad.top + ch - yPrice);

        // Price label
        ctx.fillStyle = '#ffd54f'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('$' + d.avg_entry.toFixed(2), x, yPrice - 4);

        // Accuracy dot (right axis, 50-100%)
        const accNorm = (d.win_rate - 50) / 50;
        const yAcc = pad.top + (1 - accNorm) * ch;
        ctx.fillStyle = '#4fc3f7';
        ctx.beginPath(); ctx.arc(x, yAcc, 5, 0, Math.PI*2); ctx.fill();
        ctx.fillStyle = '#4fc3f7'; ctx.font = '10px sans-serif';
        ctx.fillText(d.win_rate + '%', x, yAcc - 8);

        // Margin annotation
        const margin = ((1 - d.avg_entry) * 100).toFixed(1);
        ctx.fillStyle = +margin > 5 ? '#4caf50' : '#ef5350';
        ctx.font = '9px sans-serif';
        ctx.fillText('маржа ' + margin + '%', x, H - 8);

        // X label
        ctx.fillStyle = '#888'; ctx.font = '11px sans-serif';
        ctx.fillText('T-' + d.t_offset, x, H - 20);
    });

    // Left Y axis: Price
    ctx.fillStyle = '#ffd54f'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('$1.00', pad.left-5, pad.top+4);
    ctx.fillText('$0.75', pad.left-5, pad.top+ch/2+4);
    ctx.fillText('$0.50', pad.left-5, pad.top+ch+4);

    // Right Y axis: Accuracy
    ctx.fillStyle = '#4fc3f7'; ctx.textAlign = 'left';
    ctx.fillText('100%', W-pad.right+5, pad.top+4);
    ctx.fillText('75%', W-pad.right+5, pad.top+ch/2+4);
    ctx.fillText('50%', W-pad.right+5, pad.top+ch+4);
}

const T_OFF = [90,80,70,60,50,45,40,30,25,20,15,10,5];

function drawAccChart(data) {
    const canvas = document.getElementById('chart-acc');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 280; canvas.width = W; canvas.height = H;
    const colors = {'0.0':'#4fc3f7','0.01':'#66bb6a','0.05':'#ffa726','0.1':'#ef5350'};
    const labels = {'0.0':'все','0.01':'>0.01%','0.05':'>0.05%','0.1':'>0.10%'};
    const pad = {top:25,right:120,bottom:30,left:50};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    // 50% line
    const y50 = pad.top + 0.5*ch;
    ctx.strokeStyle = '#333'; ctx.lineWidth = 1; ctx.setLineDash([4,4]);
    ctx.beginPath(); ctx.moveTo(pad.left,y50); ctx.lineTo(pad.left+cw,y50); ctx.stroke();
    ctx.setLineDash([]);

    Object.entries(data).forEach(([thresh, points]) => {
        ctx.strokeStyle = colors[thresh]||'#aaa'; ctx.lineWidth = 2;
        ctx.beginPath(); let f = true;
        T_OFF.forEach((t,i) => {
            const v = points[t]?.accuracy;
            if (v==null) return;
            const x = pad.left + (i/(T_OFF.length-1))*cw;
            const y = pad.top + (1-v)*ch;
            f ? (ctx.moveTo(x,y),f=false) : ctx.lineTo(x,y);
            // Dot
            const save = ctx.fillStyle;
            ctx.fillStyle = colors[thresh]||'#aaa';
            ctx.beginPath(); ctx.arc(x,y,3,0,Math.PI*2); ctx.fill();
            ctx.fillStyle = save;
        });
        ctx.stroke();
    });

    // X labels
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
    T_OFF.forEach((t,i) => ctx.fillText('T-'+t+'с', pad.left+(i/(T_OFF.length-1))*cw, H-8));
    ctx.textAlign = 'right';
    ctx.fillText('50%', pad.left-5, y50+4);
    ctx.fillText('100%', pad.left-5, pad.top+4);

    // Legend
    let ly = pad.top;
    Object.entries(colors).forEach(([k,c]) => {
        ctx.fillStyle = c; ctx.fillRect(W-115, ly, 10, 10);
        ctx.fillStyle = '#aaa'; ctx.textAlign = 'left'; ctx.font = '11px sans-serif';
        ctx.fillText(labels[k]||k, W-101, ly+9);
        ly += 16;
    });
}

function drawPriceChart2(data) {
    const canvas = document.getElementById('chart-price');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 250; canvas.width = W; canvas.height = H;
    const pad = {top:20,right:20,bottom:30,left:45};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    // P10-P90 fill
    ctx.fillStyle = 'rgba(79,195,247,0.1)'; ctx.beginPath();
    T_OFF.forEach((t,i) => { const d=data[t]; if(!d)return; ctx.lineTo(pad.left+(i/(T_OFF.length-1))*cw, pad.top+(1-d.p90)*ch); });
    [...T_OFF].reverse().forEach((t,i) => { const d=data[t]; if(!d)return; ctx.lineTo(pad.left+((T_OFF.length-1-i)/(T_OFF.length-1))*cw, pad.top+(1-d.p10)*ch); });
    ctx.closePath(); ctx.fill();

    // Median
    ctx.strokeStyle = '#4fc3f7'; ctx.lineWidth = 2; ctx.beginPath(); let f=true;
    T_OFF.forEach((t,i) => { const d=data[t]; if(!d)return; const x=pad.left+(i/(T_OFF.length-1))*cw; const y=pad.top+(1-d.median)*ch; f?(ctx.moveTo(x,y),f=false):ctx.lineTo(x,y); });
    ctx.stroke();

    // 0.50 line
    ctx.strokeStyle = '#333'; ctx.lineWidth = 1; ctx.setLineDash([3,3]);
    const y50 = pad.top+0.5*ch;
    ctx.beginPath(); ctx.moveTo(pad.left,y50); ctx.lineTo(pad.left+cw,y50); ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
    T_OFF.forEach((t,i) => ctx.fillText('T-'+t, pad.left+(i/(T_OFF.length-1))*cw, H-8));
    ctx.textAlign = 'right';
    ctx.fillText('0.50', pad.left-4, y50+4);
    ctx.fillText('1.00', pad.left-4, pad.top+4);
}

function drawEVLines(canvasId, data) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 250; canvas.width = W; canvas.height = H;
    const pad = {top:20,right:80,bottom:30,left:45};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    const entries = T_OFF.filter(t=>data[t]);
    const vals = entries.flatMap(t=>[data[t].ev_taker, data[t].ev_maker]);
    const mx = Math.max(...vals,3), mn = Math.min(...vals,-3);
    const range = mx-mn||1;

    const y0 = pad.top+(1-(0-mn)/range)*ch;
    ctx.strokeStyle = '#444'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.left,y0); ctx.lineTo(pad.left+cw,y0); ctx.stroke();

    // Taker
    ctx.strokeStyle = '#ef5350'; ctx.lineWidth = 2; ctx.beginPath();
    entries.forEach((t,i) => { const x=pad.left+(i/(entries.length-1))*cw; const y=pad.top+(1-(data[t].ev_taker-mn)/range)*ch; i===0?ctx.moveTo(x,y):ctx.lineTo(x,y); });
    ctx.stroke();

    // Maker
    ctx.strokeStyle = '#4caf50'; ctx.lineWidth = 2; ctx.beginPath();
    entries.forEach((t,i) => { const x=pad.left+(i/(entries.length-1))*cw; const y=pad.top+(1-(data[t].ev_maker-mn)/range)*ch; i===0?ctx.moveTo(x,y):ctx.lineTo(x,y); });
    ctx.stroke();

    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
    entries.forEach((t,i) => ctx.fillText('T-'+t, pad.left+(i/(entries.length-1))*cw, H-8));
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ef5350'; ctx.fillText('Taker', W-70, pad.top+12);
    ctx.fillStyle = '#4caf50'; ctx.fillText('Maker', W-70, pad.top+28);
    ctx.textAlign = 'right'; ctx.fillStyle = '#666';
    ctx.fillText('0', pad.left-5, y0+4);
}

function drawHeatmap(hm) {
    const canvas = document.getElementById('chart-hm');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 200; canvas.width = W; canvas.height = H;

    const db = hm.delta_buckets || [];
    const tb = hm.t_buckets || [];
    const cells = hm.cells || {};
    if (!db.length || !tb.length) return;

    const pad = {top:25,right:20,bottom:30,left:55};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;
    const cols = db.length-1, rows = tb.length;
    const cellW = cw/cols, cellH = ch/rows;

    for (let r=0; r<rows; r++) {
        for (let c=0; c<cols; c++) {
            const key = `${db[c].toFixed(2)}_${db[c+1].toFixed(2)}_T${tb[r]}`;
            const cell = cells[key];
            const acc = cell?.accuracy;
            let color = '#1a1a2a';
            if (acc != null) {
                if (acc >= 0.9) color = '#1b5e20';
                else if (acc >= 0.75) color = '#2e7d32';
                else if (acc >= 0.6) color = '#4caf50';
                else if (acc >= 0.5) color = '#666';
                else if (acc >= 0.4) color = '#e65100';
                else color = '#b71c1c';
            }
            const x = pad.left + c*cellW;
            const y = pad.top + r*cellH;
            ctx.fillStyle = color;
            ctx.fillRect(x, y, cellW-1, cellH-1);
            if (acc != null && cellW > 30) {
                ctx.fillStyle = '#fff'; ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
                ctx.fillText((acc*100).toFixed(0)+'%', x+cellW/2, y+cellH/2+3);
                if (cell.n && cellH > 25) {
                    ctx.fillStyle = '#aaa'; ctx.font = '8px sans-serif';
                    ctx.fillText('n='+cell.n, x+cellW/2, y+cellH/2+13);
                }
            }
        }
    }

    // Labels
    ctx.fillStyle = '#888'; ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
    for (let c=0; c<cols; c++) {
        const lo = db[c], hi = db[c+1];
        ctx.fillText(`${lo>0?'+':''}${lo}..${hi>0?'+':''}${hi}`, pad.left+c*cellW+cellW/2, H-8);
    }
    ctx.textAlign = 'right';
    for (let r=0; r<rows; r++) {
        ctx.fillText('T-'+tb[r]+'с', pad.left-5, pad.top+r*cellH+cellH/2+3);
    }
    ctx.textAlign = 'center';
    ctx.fillText('Дельта BTC (%)', pad.left+cw/2, pad.top-8);
}

// ============================================================
// БЭКТЕСТ (v3 — автоматический перебор глубин)
// ============================================================
async function loadDryrun() {
    const el = document.getElementById('panel-dryrun');
    el.innerHTML = `
        <div class="card">
            <h3>Параметры</h3>
            <div class="controls">
                <label>Макс. цена токена (= мин. маржа):
                    <select id="bt-maxprice">
                        <option value="1">Любая</option>
                        <option value="0.99">≤$0.99 (маржа ≥1%)</option>
                        <option value="0.97">≤$0.97 (маржа ≥3%)</option>
                        <option selected value="0.95">≤$0.95 (маржа ≥5%)</option>
                        <option value="0.93">≤$0.93 (маржа ≥7%)</option>
                        <option value="0.90">≤$0.90 (маржа ≥10%)</option>
                        <option value="0.85">≤$0.85 (маржа ≥15%)</option>
                        <option value="0.80">≤$0.80 (маржа ≥20%)</option>
                    </select>
                </label>
                <label>Мин. дельта BTC, %:
                    <span style="display:inline-flex;align-items:center;gap:4px;background:#1e1e2e;border:1px solid #3a3a4a;border-radius:4px;padding:2px">
                        <button type="button" onclick="adjMinDelta(-0.001)" style="background:#2a2a3a;border:none;color:#ccc;width:24px;height:24px;cursor:pointer;font-weight:700;border-radius:3px" title="-0.001%">−</button>
                        <input id="bt-mindelta" type="number" step="0.001" min="0" max="2" value="0" style="width:80px;background:transparent;border:none;color:#fff;text-align:center;font-weight:600;font-size:13px;padding:2px" onchange="clampMinDelta()">
                        <button type="button" onclick="adjMinDelta(0.001)" style="background:#2a2a3a;border:none;color:#ccc;width:24px;height:24px;cursor:pointer;font-weight:700;border-radius:3px" title="+0.001%">+</button>
                    </span>
                    <span style="display:inline-flex;gap:2px;margin-left:4px">
                        <button type="button" onclick="setMinDelta(0)" class="bt-preset">0</button>
                        <button type="button" onclick="setMinDelta(0.005)" class="bt-preset">.005</button>
                        <button type="button" onclick="setMinDelta(0.01)" class="bt-preset">.01</button>
                        <button type="button" onclick="setMinDelta(0.02)" class="bt-preset">.02</button>
                        <button type="button" onclick="setMinDelta(0.05)" class="bt-preset">.05</button>
                        <button type="button" onclick="setMinDelta(0.1)" class="bt-preset">.1</button>
                    </span>
                </label>
                <label>Ордер:
                    <select id="bt-type"><option value="maker">Maker (0% комиссии)</option><option value="taker">Taker (~1.8%)</option></select>
                </label>
                <label>Рынок:
                    <select id="bt-market"><option value="">Все</option><option value="15m">15М</option><option value="5m">5М</option></select>
                </label>
                <label>Капитал: $<input id="bt-capital" type="number" value="100" min="10" max="10000" style="width:70px"></label>
                <label>Позиция:
                    <select id="bt-sizing">
                        <option value="half-kelly" selected>Half-Kelly</option>
                        <option value="kelly">Full Kelly</option>
                        <option value="quarter-kelly">Quarter-Kelly</option>
                        <option value="fixed">Фикс. 5 шеров</option>
                    </select>
                </label>
                <button onclick="runFullBacktest()">Анализ всех глубин</button>
            </div>
            <p class="dim" style="font-size:11px;margin-top:4px">
                <b>Макс. цена токена</b> — ключевой фильтр маржи.<br>
                <b>Мин. дельта BTC</b> — как в торговом боте: входим только если |BTC − open| ≥ X% на момент T-offset. 0 = все сигналы.
            </p>
        </div>
        <div id="bt-results"><div class="no-data">Нажмите «Анализ всех глубин» — система проверит T-offset от 5с до 90с и покажет ранжирование от лучшего к худшему</div></div>
        ${methodologyCard('dryrun')}
    `;
}

function adjMinDelta(d) {
    const inp = document.getElementById('bt-mindelta');
    if (!inp) return;
    let v = +inp.value + d;
    if (v < 0) v = 0;
    if (v > 2) v = 2;
    inp.value = v.toFixed(3);
}
function setMinDelta(v) {
    const inp = document.getElementById('bt-mindelta');
    if (inp) inp.value = v;
}
function clampMinDelta() {
    const inp = document.getElementById('bt-mindelta');
    if (!inp) return;
    let v = +inp.value;
    if (isNaN(v) || v < 0) v = 0;
    if (v > 2) v = 2;
    inp.value = v;
}

async function runFullBacktest() {
    const el = document.getElementById('bt-results');
    el.innerHTML = '<div class="loading">Перебор всех T-offset...</div>';

    const maxPrice = +document.getElementById('bt-maxprice').value;
    const minDelta = +document.getElementById('bt-mindelta').value;
    const orderType = document.getElementById('bt-type').value;
    const market = document.getElementById('bt-market').value;
    const capital = +document.getElementById('bt-capital').value || 100;
    const sizing = document.getElementById('bt-sizing').value;
    const isMaker = orderType === 'maker';
    const feeMult = isMaker ? 0 : 0.072;

    try {
        const params = new URLSearchParams();
        if (market) params.set('type', market);
        params.set('min_delta', String(minDelta));
        const deep = await fetchJSON('/api/sniper/deep?' + params.toString());

        if (!deep.analysis?.length) {
            el.innerHTML = '<div class="no-data">Нет данных' + (market ? ' для ' + market : '') + '</div>';
            return;
        }

        // 5-second step: T-5, T-10, T-15, ..., T-90 (1.5 min)
        const tOffsets = [];
        for (let t = 5; t <= 90; t += 5) tOffsets.push(t);
        const results = [];

        for (const tOff of tOffsets) {
            // Find matching row with selected min_delta
            // Need to pick closest available delta threshold
            const availDeltas = [...new Set(deep.analysis.filter(r => r.t_offset === tOff).map(r => r.min_delta))].sort((a,b) => Math.abs(a-minDelta) - Math.abs(b-minDelta));
            const bestDelta = availDeltas[0] ?? 0;
            const row = deep.analysis.find(r => r.t_offset === tOff && r.min_delta === bestDelta);
            if (!row || row.n < 2) continue;

            // Apply max price filter
            // Get individual trades from deep API
            const trades = (deep.best_trades || []).filter(t => t.entry_ask <= maxPrice);

            // Since deep API only returns trades for best config, we compute from row stats
            // Estimate: of row.n trades, how many have price <= maxPrice?
            // Use row stats but apply max price as proportion based on avg_entry
            const avgP = row.avg_entry;
            if (maxPrice < 1 && avgP > maxPrice) continue; // avg price too high

            const wr = row.win_rate / 100;
            const n = row.n;
            const wins = row.wins;
            const margin = (1 - avgP) * 100;
            const fee = feeMult * avgP * (1 - avgP);
            const evPerShare = isMaker ? row.ev_maker_share : row.ev_taker_share;

            // Kelly
            const avgWin = 1.0 - avgP - (isMaker ? 0 : fee);
            const avgLoss = avgP + (isMaker ? 0 : fee);
            const b = avgWin > 0 && avgLoss > 0 ? avgWin / avgLoss : 0;
            const kelly = b > 0 ? Math.max(0, Math.min((wr * b - (1 - wr)) / b, 0.5)) : 0;
            const kellyMult = sizing === 'kelly' ? 1 : sizing === 'half-kelly' ? 0.5 : sizing === 'quarter-kelly' ? 0.25 : 0;

            // Simulate equity curve (randomize win/loss order for realism)
            let bank = capital;
            const curve = [0];
            // Create array of outcomes: wins then losses, then shuffle
            const outcomes = [...Array(wins).fill(true), ...Array(n - wins).fill(false)];
            // Simple deterministic shuffle based on index
            for (let i = outcomes.length - 1; i > 0; i--) {
                const j = (i * 7 + 3) % (i + 1);
                [outcomes[i], outcomes[j]] = [outcomes[j], outcomes[i]];
            }

            for (const win of outcomes) {
                let betSize, pnl;
                if (kellyMult > 0 && kelly > 0 && bank > 0) {
                    betSize = Math.max(1, Math.floor(bank * kelly * kellyMult / avgP));
                    pnl = win ? betSize * avgWin : -betSize * avgLoss;
                } else {
                    betSize = 5;
                    pnl = win ? betSize * avgWin : -betSize * avgLoss;
                }
                bank = Math.max(0, bank + pnl);
                curve.push(bank - capital);
            }

            results.push({
                t_offset: tOff,
                n, wins, win_rate: row.win_rate,
                avg_entry: avgP,
                margin: margin.toFixed(1),
                ev: (evPerShare * 100).toFixed(2),
                fee: (fee * 100).toFixed(2),
                kelly: (kelly * 100).toFixed(1),
                total_pnl: (bank - capital).toFixed(2),
                final_bank: bank.toFixed(2),
                roi: ((bank - capital) / capital * 100).toFixed(1),
                curve,
            });
        }

        // Sort by final bank descending
        results.sort((a, b) => +b.total_pnl - +a.total_pnl);

        if (!results.length) {
            el.innerHTML = '<div class="no-data">Нет сделок с этими фильтрами. Понизьте мин. дельту или увеличьте макс. цену.</div>';
            return;
        }

        const best = results[0];
        const sizingLabel = {fixed:'фикс. 5 шеров', kelly:'Full Kelly', 'half-kelly':'Half-Kelly', 'quarter-kelly':'Quarter-Kelly'}[sizing];

        el.innerHTML = `
            <div class="card highlight">
                <h3>Лучший T-offset: T-${best.t_offset}с (${orderType}, ${sizingLabel}, $${capital})</h3>
                <div class="grid-6">
                    <div class="stat-box"><div class="value ${+best.roi>0?'green':'red'}">${+best.roi>0?'+':''}${best.roi}%</div><div class="label">ROI</div></div>
                    <div class="stat-box"><div class="value">${best.n}</div><div class="label">Сделок</div></div>
                    <div class="stat-box"><div class="value ${best.win_rate>55?'green':''}">${best.win_rate}%</div><div class="label">Винрейт</div></div>
                    <div class="stat-box"><div class="value">$${best.avg_entry.toFixed(3)}</div><div class="label">Ср.вход</div></div>
                    <div class="stat-box"><div class="value">${best.margin}%</div><div class="label">Маржа</div></div>
                    <div class="stat-box"><div class="value ${+best.total_pnl>0?'green':'red'}">$${best.total_pnl}</div><div class="label">P&L</div></div>
                </div>
            </div>

            <div class="grid-2">
                <div class="card">
                    <canvas id="bt-pnl-bars" height="260"></canvas>
                </div>
                <div class="card">
                    <canvas id="bt-top-curves" height="260"></canvas>
                </div>
            </div>

            <div class="card">
                <h3>Рейтинг T-offset</h3>
                <table>
                    <tr><th>Ранг</th><th>T-offset, с</th><th>Сделок, шт</th><th>Винрейт, %</th><th>Ср.вход, $</th><th>Маржа, %</th><th>EV/шер, ц</th><th>Kelly, %</th><th>P&L, $</th><th>ROI, %</th><th>Финал, $</th></tr>
                    ${results.map((r, i) => `<tr style="${i===0?'background:rgba(76,175,80,0.05)':''}${+r.total_pnl<0?'opacity:0.6':''}">
                        <td>${i+1}</td>
                        <td style="font-weight:600">T-${r.t_offset}с</td>
                        <td>${r.n}</td>
                        <td class="${r.win_rate>55?'green':r.win_rate<50?'red':''}">${r.win_rate}%</td>
                        <td>$${r.avg_entry.toFixed(3)}</td>
                        <td class="${+r.margin>5?'green':+r.margin<2?'red':''}">${r.margin}%</td>
                        <td class="${+r.ev>0?'win':'loss'}">${r.ev}ц</td>
                        <td>${r.kelly}%</td>
                        <td class="${+r.total_pnl>0?'win':'loss'}">$${r.total_pnl}</td>
                        <td class="${+r.roi>0?'green':'red'}">${+r.roi>0?'+':''}${r.roi}%</td>
                        <td>$${r.final_bank}</td>
                    </tr>`).join('')}
                </table>
            </div>

            <div class="card">
                <div style="font-size:11px;color:#666;line-height:1.5">
                    <b>Макс. цена:</b> $${maxPrice} (маржа ≥${((1-maxPrice)*100).toFixed(0)}%) | <b>Мин. дельта:</b> ${minDelta}% | <b>Ордер:</b> ${orderType} (${isMaker?'0% fee':'~1.8% fee'}) | <b>Размер:</b> ${sizingLabel} | <b>Капитал:</b> $${capital} | <b>Диапазон:</b> T-5с...T-90с
                </div>
            </div>
        `;

        drawMultiEquity(results);
    } catch(e) {
        el.innerHTML = `<div class="no-data">Ошибка: ${e.message}</div>`;
    }
}

function drawMultiEquity(results) {
    // Two views:
    // 1. P&L bar chart by T-offset (all 42 results, clean)
    // 2. Top-5 equity curves with gradient
    drawPnlBars(results);
    drawTopCurves(results);
}

function drawPnlBars(results) {
    const canvas = document.getElementById('bt-pnl-bars');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 260;
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    ctx.clearRect(0, 0, W, H);
    const pad = {top:20, right:20, bottom:40, left:55};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    // Sort by t_offset ascending for x-axis
    const sorted = [...results].sort((a,b) => a.t_offset - b.t_offset);
    const vals = sorted.map(r => +r.total_pnl);
    const mn = Math.min(0, ...vals);
    const mx = Math.max(0, ...vals);
    const range = mx - mn || 1;

    // Zero line
    const y0 = pad.top + (1-(0-mn)/range)*ch;
    ctx.strokeStyle = '#444'; ctx.lineWidth = 1; ctx.setLineDash([4,4]);
    ctx.beginPath(); ctx.moveTo(pad.left, y0); ctx.lineTo(pad.left+cw, y0); ctx.stroke();
    ctx.setLineDash([]);

    const barW = cw / sorted.length * 0.78;
    const gap = cw / sorted.length;

    // Find best for highlight
    const bestPnl = Math.max(...vals);

    sorted.forEach((r, i) => {
        const x = pad.left + i * gap + (gap - barW) / 2;
        const pnl = +r.total_pnl;
        const yTop = pad.top + (1 - (Math.max(pnl, 0) - mn) / range) * ch;
        const yBot = pad.top + (1 - (Math.min(pnl, 0) - mn) / range) * ch;
        const isBest = pnl === bestPnl && pnl > 0;

        // Color gradient: green for profit, red for loss, highlight best
        let color;
        if (pnl > 0) {
            const intensity = Math.min(1, pnl / mx);
            color = isBest ? '#4caf50' : `rgba(76,175,80,${0.3 + 0.5*intensity})`;
        } else {
            const intensity = Math.min(1, Math.abs(pnl) / Math.abs(mn || 1));
            color = `rgba(239,83,80,${0.3 + 0.5*intensity})`;
        }
        ctx.fillStyle = color;
        ctx.fillRect(x, yTop, barW, yBot - yTop);

        if (isBest) {
            ctx.strokeStyle = '#4caf50'; ctx.lineWidth = 2;
            ctx.strokeRect(x, yTop, barW, yBot - yTop);
            // Best label above
            ctx.fillStyle = '#4caf50'; ctx.font = 'bold 10px sans-serif'; ctx.textAlign = 'center';
            ctx.fillText('$' + pnl.toFixed(2), x + barW/2, yTop - 4);
        }
    });

    // X axis labels — every 5th tick (T-25, T-50, T-75...)
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
    sorted.forEach((r, i) => {
        if (r.t_offset % 25 !== 0 && r.t_offset !== 5 && r.t_offset !== 210) return;
        const x = pad.left + i * gap + gap/2;
        ctx.fillText('T-' + r.t_offset, x, H - 20);
    });
    ctx.fillStyle = '#444'; ctx.font = '9px sans-serif';
    ctx.fillText('T-offset (секунды до конца окна)', pad.left + cw/2, H - 6);

    // Y labels
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('$' + mx.toFixed(1), pad.left - 5, pad.top + 8);
    ctx.fillText('$0', pad.left - 5, y0 + 4);
    if (mn < 0) ctx.fillText('$' + mn.toFixed(1), pad.left - 5, pad.top + ch);

    // Title
    ctx.fillStyle = '#888'; ctx.font = '11px sans-serif'; ctx.textAlign = 'left';
    ctx.fillText('P&L по T-offset (все глубины)', pad.left, 13);
}

function drawTopCurves(results) {
    const canvas = document.getElementById('bt-top-curves');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 260;
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    ctx.clearRect(0, 0, W, H);
    const pad = {top:20, right:90, bottom:30, left:55};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    // Top 5 by total_pnl
    const top5 = [...results].sort((a,b) => +b.total_pnl - +a.total_pnl).slice(0, 5);
    if (!top5.length) return;

    const allVals = top5.flatMap(r => r.curve);
    const mn = Math.min(0, ...allVals);
    const mx = Math.max(0, ...allVals);
    const range = mx - mn || 1;
    const maxLen = Math.max(...top5.map(r => r.curve.length));

    // Gradient colors (best to worst)
    const colors = ['#4caf50', '#8bc34a', '#ffd54f', '#ffa726', '#ef5350'];

    // Zero line
    const y0 = pad.top + (1-(0-mn)/range)*ch;
    ctx.strokeStyle = '#2a2a3a'; ctx.lineWidth = 1; ctx.setLineDash([4,4]);
    ctx.beginPath(); ctx.moveTo(pad.left, y0); ctx.lineTo(pad.left+cw, y0); ctx.stroke();
    ctx.setLineDash([]);

    // Draw curves from worst (behind) to best (front)
    [...top5].reverse().forEach((r, idxRev) => {
        const idx = top5.length - 1 - idxRev;
        const c = r.curve;
        ctx.strokeStyle = colors[idx] || '#888';
        ctx.lineWidth = idx === 0 ? 3 : 1.5;
        ctx.globalAlpha = idx === 0 ? 1 : 0.75;
        ctx.beginPath();
        c.forEach((v, i) => {
            const x = pad.left + (i / Math.max(c.length-1, 1)) * cw;
            const y = pad.top + (1-(v-mn)/range) * ch;
            i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
        });
        ctx.stroke();
    });
    ctx.globalAlpha = 1;

    // Labels at end (stacked, no collision)
    top5.forEach((r, idx) => {
        ctx.fillStyle = colors[idx] || '#888';
        ctx.font = idx === 0 ? 'bold 11px sans-serif' : '10px sans-serif';
        ctx.textAlign = 'left';
        const labelY = pad.top + 14 + idx * 16;
        // Color swatch
        ctx.fillRect(pad.left + cw + 4, labelY - 6, 10, 3);
        ctx.fillText(`T-${r.t_offset}с`, pad.left + cw + 18, labelY);
        ctx.font = '10px sans-serif';
        ctx.fillText(`$${(+r.total_pnl).toFixed(2)}`, pad.left + cw + 18, labelY + 12);
    });

    // Y labels
    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('$' + mx.toFixed(1), pad.left - 5, pad.top + 8);
    ctx.fillText('$0', pad.left - 5, y0 + 4);
    if (mn < 0) ctx.fillText('$' + mn.toFixed(1), pad.left - 5, pad.top + ch);

    // X axis
    ctx.fillStyle = '#444'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('Номер сделки', pad.left + cw / 2, H - 10);

    // Title
    ctx.fillStyle = '#888'; ctx.font = '11px sans-serif'; ctx.textAlign = 'left';
    ctx.fillText('ТОП-5 кривых капитала', pad.left, 13);
}

// Old runBacktest/runGridSearch removed — replaced by runFullBacktest above
// Kept for legacy API compat:
async function _legacyBacktest() {
    // unused
    const params = {};
    const data = await fetch('/api/backtest', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify(params)
    }).then(r=>r.json());
    // Filter by max price
    const maxP = +document.getElementById('bt-maxprice').value;
    if (maxP < 1 && data.trades) {
        data.trades = data.trades.filter(t => t.price <= maxP);
        // Recalc stats
        if (data.trades.length) {
            const wins = data.trades.filter(t=>t.win);
            const pnls = data.trades.map(t=>t.pnl);
            data.stats.total = data.trades.length;
            data.stats.wins = wins.length;
            data.stats.losses = data.trades.length - wins.length;
            data.stats.win_rate = +(wins.length/data.trades.length*100).toFixed(1);
            data.stats.total_pnl = +pnls.reduce((a,b)=>a+b,0).toFixed(3);
            data.stats.avg_win = wins.length ? +(wins.reduce((a,t)=>a+t.pnl,0)/wins.length).toFixed(4) : 0;
            const losses = data.trades.filter(t=>!t.win);
            data.stats.avg_loss = losses.length ? +(losses.reduce((a,t)=>a+t.pnl,0)/losses.length).toFixed(4) : 0;
        } else {
            data.stats.total = 0;
        }
    }

    const s = data.stats;
    if (!s.total) { el.innerHTML = '<div class="no-data">Нет сделок по этим параметрам. Попробуйте снизить мин.дельту или изменить T-offset.</div>'; return; }

    // Apply Kelly position sizing simulation
    const sizing = document.getElementById('bt-sizing').value;
    const capital = +document.getElementById('bt-capital').value || 100;
    if (sizing !== 'fixed' && data.trades.length >= 2) {
        const kellyMult = sizing === 'kelly' ? 1.0 : sizing === 'half-kelly' ? 0.5 : 0.25;
        let bank = capital;
        const kellyCurve = [0];
        // First pass: compute win rate and avg win/loss for Kelly
        const wr0 = s.win_rate / 100;
        const avgW = Math.abs(s.avg_win);
        const avgL = Math.abs(s.avg_loss);
        const b0 = avgW / avgL || 1;
        const kellyFrac = Math.max(0, Math.min((wr0 * b0 - (1 - wr0)) / b0, 0.5)) * kellyMult;

        data.trades.forEach(t => {
            const betSize = Math.max(1, Math.floor(bank * kellyFrac / (t.price || 0.5)));
            const pnl = t.win ? betSize * (1.0 - t.price) : -betSize * t.price;
            bank += pnl;
            kellyCurve.push(bank - capital);
        });
        s._kelly_curve = kellyCurve;
        s._kelly_frac = (kellyFrac * 100).toFixed(1);
        s._kelly_final = bank.toFixed(2);
        s._kelly_label = sizing;
    }

    el.innerHTML = `
        <div class="grid-6">
            <div class="card"><div class="stat-box"><div class="value">${s.total}</div><div class="label">Сделок</div></div></div>
            <div class="card"><div class="stat-box"><div class="value ${s.win_rate>50?'green':'red'}">${s.win_rate}%</div><div class="label">Винрейт</div></div></div>
            <div class="card"><div class="stat-box"><div class="value ${s.total_pnl>0?'green':'red'}">$${s.total_pnl.toFixed(2)}</div><div class="label">P&L</div></div></div>
            <div class="card"><div class="stat-box"><div class="value green">$${s.avg_win.toFixed(3)}</div><div class="label">Ср.выигрыш</div></div></div>
            <div class="card"><div class="stat-box"><div class="value red">$${Math.abs(s.avg_loss).toFixed(3)}</div><div class="label">Ср.проигрыш</div></div></div>
            <div class="card"><div class="stat-box"><div class="value">${s.profit_factor === Infinity ? '&infin;' : s.profit_factor + 'x'}</div><div class="label">Профит-фактор</div></div></div>
        </div>
        ${s._kelly_curve ? `
        <div class="card highlight" style="margin-bottom:12px">
            <h3>${s._kelly_label} Sizing ($${capital} капитал)</h3>
            <div class="grid-3">
                <div class="stat-box"><div class="value">${s._kelly_frac}%</div><div class="label">Доля капитала на сделку</div></div>
                <div class="stat-box"><div class="value ${+s._kelly_final > capital ? 'green' : 'red'}">$${s._kelly_final}</div><div class="label">Финальный баланс</div></div>
                <div class="stat-box"><div class="value ${+s._kelly_final > capital ? 'green' : 'red'}">${(((+s._kelly_final) - capital) / capital * 100).toFixed(1)}%</div><div class="label">Доходность</div></div>
            </div>
        </div>` : ''}
        <div class="grid-2" style="margin-bottom:0">
        </div>
        <div class="grid-2">
            <div class="card">
                <h3>Кривая капитала</h3>
                <canvas id="equity-chart" height="200"></canvas>
            </div>
            <div class="card">
                <h3>Сделки</h3>
                <div style="max-height:200px;overflow-y:auto">
                <table>
                    <tr><th>Время</th><th>Сторона</th><th>Цена</th><th>Дельта</th><th>Исход</th><th>P&L</th></tr>
                    ${data.trades.slice(-30).reverse().map(t => `<tr>
                        <td>${t.slug?.replace('btc-updown-','')}</td>
                        <td><span class="badge ${t.side?.toLowerCase()}">${t.side}</span></td>
                        <td>${t.price?.toFixed(3)}</td>
                        <td>${t.btc_delta?.toFixed(3)}%</td>
                        <td><span class="badge ${t.outcome?.toLowerCase()}">${t.outcome}</span></td>
                        <td class="${t.pnl>0?'win':'loss'}">$${t.pnl?.toFixed(3)}</td>
                    </tr>`).join('')}
                </table>
                </div>
            </div>
        </div>
    `;
    if (s._kelly_curve) drawEquity(s._kelly_curve);
    else if (s.equity_curve) drawEquity(s.equity_curve);
}

async function runGridSearch() {
    const el = document.getElementById('bt-results');
    el.innerHTML = '<div class="loading">Grid Search по всем конфигурациям...</div>';
    try {
        const market = document.getElementById('bt-market').value;
        const maxP = +document.getElementById('bt-maxprice').value;
        const size = +document.getElementById('bt-size').value;
        const deep = await fetchJSON(`/api/sniper/deep${market ? '?type='+market : ''}`);
        let rows = deep.analysis;

        // Apply max price filter display
        if (maxP < 1) {
            rows = rows.filter(r => r.avg_entry <= maxP);
        }

        if (!rows.length) {
            el.innerHTML = '<div class="no-data">Нет конфигураций с ценой входа ≤ $' + maxP.toFixed(2) + '. Попробуйте увеличить порог.</div>';
            return;
        }

        el.innerHTML = `
            <div class="card highlight">
                <h3>Grid Search: ${rows.length} конфигураций (${deep.total_sessions} сессий, ${size} шеров)</h3>
                <p class="dim" style="font-size:12px">Отсортировано по EV Maker (убывание). Зелёные строки — прибыльные.</p>
            </div>
            <div class="card">
                <div style="max-height:500px;overflow-y:auto">
                <table>
                    <tr>
                        <th>#</th><th>T-offset</th><th>Сделок</th><th>Винрейт</th>
                        <th>Ср.цена</th><th>Маржа</th>
                        <th>EV Taker/шер</th><th>EV Maker/шер</th>
                        <th>Итого Taker (${size}ш)</th><th>Итого Maker (${size}ш)</th>
                        <th>Kelly %</th>
                    </tr>
                    ${rows.map((r, i) => {
                        const profitable = r.ev_maker_share > 0;
                        return `<tr style="${profitable ? 'background:rgba(76,175,80,0.05)' : ''}">
                            <td>${i+1}</td>
                            <td>T-${r.t_offset}с</td>
                                                        <td>${r.n}</td>
                            <td class="${r.win_rate>55?'green':r.win_rate<50?'red':''}">${r.win_rate}%</td>
                            <td>$${r.avg_entry.toFixed(3)}</td>
                            <td class="${(1-r.avg_entry)*100>5?'green':(1-r.avg_entry)*100<2?'red':''}">${((1-r.avg_entry)*100).toFixed(1)}%</td>
                            <td class="${r.ev_taker_share>0?'win':'loss'}">${(r.ev_taker_share*100).toFixed(2)}ц</td>
                            <td class="${r.ev_maker_share>0?'win':'loss'}">${(r.ev_maker_share*100).toFixed(2)}ц</td>
                            <td class="${r.ev_taker_5sh>0?'win':'loss'}">$${(r.ev_taker_5sh * size/5).toFixed(3)}</td>
                            <td class="${r.ev_maker_5sh>0?'win':'loss'}">$${(r.ev_maker_5sh * size/5).toFixed(3)}</td>
                            <td>${r.kelly_pct}%</td>
                        </tr>`;
                    }).join('')}
                </table>
                </div>
            </div>
            <div class="card">
                <h3>Хитмап: T-offset x Мин.дельта -> EV Maker (ц/шер)</h3>
                <canvas id="grid-heatmap" height="250"></canvas>
            </div>
        `;
        drawGridHeatmap(rows);
    } catch(e) {
        el.innerHTML = `<div class="no-data">Ошибка: ${e.message}</div>`;
    }
}

function drawGridHeatmap(rows) {
    const canvas = document.getElementById('grid-heatmap');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 240; canvas.width = W; canvas.height = H;
    const pad = {top:25, right:20, bottom:35, left:65};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    const toffs = [...new Set(rows.map(r=>r.t_offset))].sort((a,b)=>b-a);
    const deltas = [...new Set(rows.map(r=>r.min_delta))].sort((a,b)=>a-b);
    const map = {};
    rows.forEach(r => { map[r.t_offset+'_'+r.min_delta] = r; });

    const cellW = cw / toffs.length;
    const cellH = ch / deltas.length;

    for (let di=0; di<deltas.length; di++) {
        for (let ti=0; ti<toffs.length; ti++) {
            const r = map[toffs[ti]+'_'+deltas[di]];
            const x = pad.left + ti*cellW;
            const y = pad.top + di*cellH;
            let color = '#1a1a2a';
            if (r) {
                const ev = r.ev_maker_share * 100;
                if (ev > 3) color = '#1b5e20';
                else if (ev > 1) color = '#2e7d32';
                else if (ev > 0) color = '#4caf50';
                else if (ev > -2) color = '#555';
                else if (ev > -5) color = '#e65100';
                else color = '#b71c1c';
            }
            ctx.fillStyle = color;
            ctx.fillRect(x, y, cellW-1, cellH-1);
            if (r && cellW > 35) {
                ctx.fillStyle = '#fff'; ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
                ctx.fillText((r.ev_maker_share*100).toFixed(1)+'ц', x+cellW/2, y+cellH/2+3);
                if (cellH > 25) {
                    ctx.fillStyle = '#aaa'; ctx.font = '8px sans-serif';
                    ctx.fillText('n='+r.n, x+cellW/2, y+cellH/2+13);
                }
            }
        }
    }

    ctx.fillStyle = '#888'; ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
    toffs.forEach((t,i) => ctx.fillText('T-'+t+'с', pad.left+i*cellW+cellW/2, H-8));
    ctx.textAlign = 'right';
    deltas.forEach((d,i) => ctx.fillText('>'+d+'%', pad.left-5, pad.top+i*cellH+cellH/2+3));
    ctx.textAlign = 'center'; ctx.fillText('T-offset', pad.left+cw/2, pad.top-8);
}

function drawEquity(curve) {
    const canvas = document.getElementById('equity-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 190; canvas.width = W; canvas.height = H;
    const pad = 25;
    const mn = Math.min(0,...curve), mx = Math.max(0,...curve);
    const range = mx-mn||1;

    // Fill
    const positive = curve[curve.length-1] > 0;
    ctx.fillStyle = positive ? 'rgba(76,175,80,0.1)' : 'rgba(239,83,80,0.1)';
    const y0 = pad + (1-(0-mn)/range)*(H-2*pad);
    ctx.beginPath();
    curve.forEach((v,i) => { const x=pad+(i/(curve.length-1))*(W-2*pad); const y=pad+(1-(v-mn)/range)*(H-2*pad); i===0?ctx.moveTo(x,y):ctx.lineTo(x,y); });
    ctx.lineTo(W-pad, y0); ctx.lineTo(pad, y0); ctx.closePath(); ctx.fill();

    // Line
    ctx.strokeStyle = positive ? '#4caf50' : '#ef5350'; ctx.lineWidth = 1.5; ctx.beginPath();
    curve.forEach((v,i) => { const x=pad+(i/(curve.length-1))*(W-2*pad); const y=pad+(1-(v-mn)/range)*(H-2*pad); i===0?ctx.moveTo(x,y):ctx.lineTo(x,y); });
    ctx.stroke();

    // Zero
    ctx.strokeStyle = '#444'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad,y0); ctx.lineTo(W-pad,y0); ctx.stroke();

    ctx.fillStyle = '#666'; ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
    ctx.fillText('$'+mx.toFixed(2), pad-4, pad+8);
    if (mn<0) ctx.fillText('$'+mn.toFixed(2), pad-4, H-pad);
    ctx.fillText('$0', pad-4, y0+4);
}

// ============================================================
// 15М vs 5М — ПОЛНОЕ СРАВНЕНИЕ
// ============================================================
async function loadCompare() {
    const el = document.getElementById('panel-compare');
    el.innerHTML = '<div class="loading">Анализ 15М и 5М рынков...</div>';
    try {
        const data = await fetchJSON('/api/compare');
        const m15 = data.m15;
        const m5 = data.m5;

        if (!m15 && !m5) {
            el.innerHTML = '<div class="no-data"><h3>Нет данных</h3><p>Коллектор собирает данные. Подождите.</p></div>';
            return;
        }

        // Verdict logic
        let verdict = '', verdictClass = '';
        if (!m5) {
            verdict = 'Данных по 5М пока нет — коллектор запущен, сбор 5М начался. Ниже анализ 15М. Сравнение появится когда накопятся 5М сессии.';
            verdictClass = 'yellow';
        } else if (m15 && m5) {
            const best15 = m15.rows.reduce((a,b) => a.ev_maker > b.ev_maker ? a : b, {ev_maker:-999});
            const best5 = m5.rows.reduce((a,b) => a.ev_maker > b.ev_maker ? a : b, {ev_maker:-999});
            if (best5.ev_maker > best15.ev_maker && best5.ev_maker > 0) {
                verdict = `5М выгоднее: лучший EV maker ${best5.ev_maker.toFixed(1)}ц/шер (T-${best5.t_offset}с) vs 15М ${best15.ev_maker.toFixed(1)}ц/шер. Больше сделок за день, но и больше шума.`;
                verdictClass = 'green';
            } else if (best15.ev_maker > 0) {
                verdict = `15М выгоднее: лучший EV maker ${best15.ev_maker.toFixed(1)}ц/шер (T-${best15.t_offset}с) vs 5М ${best5.ev_maker.toFixed(1)}ц/шер. 15М более предсказуемы.`;
                verdictClass = 'blue';
            } else {
                verdict = `Обе убыточны при текущих данных. 15М: ${best15.ev_maker.toFixed(1)}ц, 5М: ${best5.ev_maker.toFixed(1)}ц. Рынок эффективен — цена токена слишком высока для маржи.`;
                verdictClass = 'red';
            }
        }

        const renderSide = (m, label, color) => {
            if (!m) return `<div class="card"><div class="no-data" style="padding:20px"><h3>${label}: нет данных</h3><p>Коллектор собирает. Первые сессии появятся через ${label === '5М' ? '5' : '15'} мин.</p></div></div>`;
            return `
                <div class="card">
                    <h3 style="color:${color}">${label} рынки</h3>
                    <div class="grid-3" style="margin-bottom:12px">
                        <div class="stat-box"><div class="value">${m.total}</div><div class="label">Сессий</div></div>
                        <div class="stat-box"><div class="value"><span class="green">${m.up}</span>/<span class="red">${m.down}</span></div><div class="label">Up / Down</div></div>
                        <div class="stat-box"><div class="value">${m.reversal_rate}%</div><div class="label">Реверсы</div><div class="sub">разворот после середины</div></div>
                    </div>
                    <table>
                        <tr><th>T-offset, с</th><th>N, шт</th><th>WR, %</th><th>Ср.цена, $</th><th>Маржа, %</th><th>EV Taker, ц</th><th>EV Maker, ц</th><th>Ср.дельта, %</th></tr>
                        ${m.rows.map(r => `<tr>
                            <td>T-${r.t_offset}с</td>
                            <td>${r.n}</td>
                            <td class="${r.win_rate>55?'green':r.win_rate<50?'red':''}">${r.win_rate}%</td>
                            <td>$${r.avg_price.toFixed(3)}</td>
                            <td class="${r.margin>5?'green':r.margin<2?'red':''}">${r.margin}%</td>
                            <td class="${r.ev_taker>0?'win':'loss'}">${r.ev_taker}ц</td>
                            <td class="${r.ev_maker>0?'win':'loss'}">${r.ev_maker}ц</td>
                            <td>${r.avg_delta}%</td>
                        </tr>`).join('')}
                    </table>
                </div>
            `;
        };

        el.innerHTML = `
            <div class="card highlight">
                <h3>Вердикт: стоит ли лезть на 5М?</h3>
                <p class="${verdictClass}" style="font-size:15px;padding:8px 0">${verdict}</p>
                <div style="margin-top:12px;font-size:12px;color:#888">
                    <b>Теория:</b> 5М окна = 300с, 3 штуки внутри каждого 15М. Потенциально 3x больше сделок/день.
                    Но: меньше времени на формирование тренда, Chainlink oracle update (0.5с) = больший % от окна,
                    чаще mispricings но и чаще шум. Реверсы на 5М ~15-20% vs ~8-12% на 15М.
                </div>
            </div>

            ${m15 && m5 ? `
            <div class="card">
                <h3>EV Maker: 15М (синий) vs 5М (оранжевый)</h3>
                <canvas id="cmp-ev-chart" height="260"></canvas>
            </div>` : ''}

            <div class="grid-2">
                ${renderSide(m15, '15М', '#4fc3f7')}
                ${renderSide(m5, '5М', '#ffa726')}
            </div>

            ${m15 && m5 ? `
            <div class="card">
                <h3>Сравнительная таблица (лучшие конфигурации)</h3>
                <table>
                    <tr><th></th><th>15М</th><th>5М</th><th>Разница</th></tr>
                    <tr><td>Сессий</td><td>${m15.total}</td><td>${m5.total}</td><td>${m5.total > m15.total ? '+' : ''}${m5.total - m15.total}</td></tr>
                    <tr><td>% реверсов</td><td>${m15.reversal_rate}%</td><td>${m5.reversal_rate}%</td><td class="${m5.reversal_rate > m15.reversal_rate ? 'red' : 'green'}">${m5.reversal_rate > m15.reversal_rate ? '+' : ''}${(m5.reversal_rate - m15.reversal_rate).toFixed(1)}%</td></tr>
                    ${(() => {
                        const b15 = m15.rows.reduce((a,b) => a.ev_maker > b.ev_maker ? a : b, m15.rows[0] || {});
                        const b5 = m5.rows.reduce((a,b) => a.ev_maker > b.ev_maker ? a : b, m5.rows[0] || {});
                        return `
                        <tr><td>Лучший T-offset</td><td>T-${b15.t_offset || '?'}с</td><td>T-${b5.t_offset || '?'}с</td><td>—</td></tr>
                        <tr><td>Лучший WR</td><td>${b15.win_rate || '?'}%</td><td>${b5.win_rate || '?'}%</td><td class="${(b5.win_rate||0) > (b15.win_rate||0) ? 'green' : 'red'}">${((b5.win_rate||0)-(b15.win_rate||0)).toFixed(1)}%</td></tr>
                        <tr><td>Лучший EV Maker</td><td class="${(b15.ev_maker||0)>0?'green':'red'}">${b15.ev_maker || '?'}ц</td><td class="${(b5.ev_maker||0)>0?'green':'red'}">${b5.ev_maker || '?'}ц</td><td class="${(b5.ev_maker||0) > (b15.ev_maker||0) ? 'green' : 'red'}">${((b5.ev_maker||0)-(b15.ev_maker||0)).toFixed(1)}ц</td></tr>
                        <tr><td>Ср. маржа</td><td>${b15.margin || '?'}%</td><td>${b5.margin || '?'}%</td><td>${((b5.margin||0)-(b15.margin||0)).toFixed(1)}%</td></tr>
                        `;
                    })()}
                </table>
            </div>
            ` : ''}

            ${methodologyCard('compare')}
        `;

        if (m15 && m5) drawCompareEV(m15.rows, m5.rows);
    } catch(e) { el.innerHTML = `<div class="no-data">Ошибка: ${e.message}</div>`; }
}

function drawCompareEV(rows15, rows5) {
    const canvas = document.getElementById('cmp-ev-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.parentElement.clientWidth - 32;
    const H = 250; canvas.width = W; canvas.height = H;
    const pad = {top:20, right:20, bottom:35, left:50};
    const cw = W-pad.left-pad.right, ch = H-pad.top-pad.bottom;

    const allT = [...new Set([...rows15.map(r=>r.t_offset), ...rows5.map(r=>r.t_offset)])].sort((a,b)=>b-a);
    const map15 = Object.fromEntries(rows15.map(r=>[r.t_offset, r]));
    const map5 = Object.fromEntries(rows5.map(r=>[r.t_offset, r]));

    const vals = [...rows15.map(r=>r.ev_maker), ...rows5.map(r=>r.ev_maker)];
    const mx = Math.max(...vals, 2), mn = Math.min(...vals, -5);
    const range = mx - mn || 1;
    const barW = Math.min(18, cw / allT.length / 3);

    const y0 = pad.top + (1-(0-mn)/range)*ch;
    ctx.strokeStyle = '#444'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.left,y0); ctx.lineTo(pad.left+cw,y0); ctx.stroke();

    allT.forEach((t, i) => {
        const x = pad.left + (i+0.5)/allT.length * cw;
        const d15 = map15[t], d5 = map5[t];

        if (d15) {
            const y = pad.top + (1-(d15.ev_maker-mn)/range)*ch;
            ctx.fillStyle = d15.ev_maker >= 0 ? 'rgba(79,195,247,0.7)' : 'rgba(79,195,247,0.3)';
            ctx.fillRect(x-barW-1, Math.min(y0,y), barW, Math.abs(y-y0));
            ctx.fillStyle = '#4fc3f7'; ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
            ctx.fillText(d15.ev_maker.toFixed(1), x-barW/2-1, d15.ev_maker>=0?y-3:y+10);
        }
        if (d5) {
            const y = pad.top + (1-(d5.ev_maker-mn)/range)*ch;
            ctx.fillStyle = d5.ev_maker >= 0 ? 'rgba(255,167,38,0.7)' : 'rgba(255,167,38,0.3)';
            ctx.fillRect(x+1, Math.min(y0,y), barW, Math.abs(y-y0));
            ctx.fillStyle = '#ffa726'; ctx.font = '9px sans-serif'; ctx.textAlign = 'center';
            ctx.fillText(d5.ev_maker.toFixed(1), x+barW/2+1, d5.ev_maker>=0?y-3:y+10);
        }

        ctx.fillStyle = '#888'; ctx.font = '11px sans-serif'; ctx.textAlign = 'center';
        ctx.fillText('T-'+t+'с', x, H-8);
    });

    ctx.textAlign = 'left';
    ctx.fillStyle = '#4fc3f7'; ctx.fillRect(pad.left,3,10,10);
    ctx.fillStyle = '#aaa'; ctx.fillText('15М', pad.left+14, 12);
    ctx.fillStyle = '#ffa726'; ctx.fillRect(pad.left+55,3,10,10);
    ctx.fillStyle = '#aaa'; ctx.fillText('5М', pad.left+69, 12);
    ctx.textAlign = 'right'; ctx.fillStyle = '#666'; ctx.font = '10px sans-serif';
    ctx.fillText('0ц', pad.left-5, y0+3);
}

// ============================================================
// СТРАТЕГИИ (фоновый движок)
// ============================================================
let _stratsFilter = { market: '', min_delta: '' };
let _stratsFilterDebounce = null;
let _stratsShellBuilt = false;

async function loadStrategies() {
    const el = document.getElementById('panel-strats');
    if (!_stratsShellBuilt || !el.querySelector('#strats-data')) {
        el.innerHTML = `
            <div id="strats-header"></div>
            <div id="strats-data"><div class="loading">Загрузка стратегий...</div></div>
        `;
        _stratsShellBuilt = true;
    }
    await refreshStrategiesData();
}

async function refreshStrategiesData() {
    const dataEl = document.getElementById('strats-data');
    if (!dataEl) return;
    try {
        const params = new URLSearchParams();
        if (_stratsFilter.market) params.set('market', _stratsFilter.market);
        if (_stratsFilter.min_delta !== '') params.set('min_delta', _stratsFilter.min_delta);
        const q = params.toString();
        const data = await fetchJSON('/api/strategies' + (q ? '?' + q : ''));
        renderStrategies(data);
    } catch(e) {
        dataEl.innerHTML = `<div class="no-data">Ошибка: ${e.message}</div>`;
    }
}

function setStrategyFilter(key, value) {
    _stratsFilter[key] = value;
    // Defer to next tick so the onchange event fully completes
    // before we touch the DOM
    if (_stratsFilterDebounce) clearTimeout(_stratsFilterDebounce);
    _stratsFilterDebounce = setTimeout(() => {
        requestAnimationFrame(() => refreshStrategiesData());
    }, 80);
}

function renderStrategies(data) {
    const headerEl = document.getElementById('strats-header');
    const dataEl = document.getElementById('strats-data');
    if (!headerEl || !dataEl) return;
    const strats = data.strategies || [];
    const top10 = strats.slice(0, 10);
    const profitable = strats.filter(s => s.daily_growth_adj > 0);
    const updatedAt = data.updated_at ? new Date(data.updated_at * 1000).toLocaleString('ru-RU') : '—';
    const best = top10[0];
    const obsDays = data.obs_days || 0;
    const obsH = data.obs_hours || 0;

    let verdict = '', vClass = '';
    if (!strats.length) {
        verdict = 'Нет данных для анализа.';
        vClass = 'yellow';
    } else if (!best || best.daily_growth_adj <= 0) {
        verdict = `Из ${data.total_tested} конфигураций ни одна не даёт суточного прироста банка. Рынок эффективен — цена токена отражает реальную вероятность.`;
        vClass = 'red';
    } else {
        const mktLabel = best.market==='all'?'все рынки':best.market.toUpperCase();
        verdict = `Лучшая: ${best.order_type} T-${best.t_offset}с, ${mktLabel}, вход≤$${best.max_price} → ~${best.trades_per_day} сделок/день, +${best.daily_growth_adj}%/день (Half-Kelly от $100 = $${(100 * (1 + best.daily_growth_adj/100)).toFixed(2)} за сутки)`;
        vClass = best.daily_growth_adj > 1 ? 'green' : 'yellow';
    }

    const headerHTML = `
        <div class="card highlight">
            <h3>Движок стратегий — ранжирование по суточному приросту банка</h3>
            <div class="grid-4" style="margin-bottom:12px">
                <div class="stat-box"><div class="value blue">${data.total_tested || 0}</div><div class="label">Стратегий проверено</div></div>
                <div class="stat-box"><div class="value green">${profitable.length}</div><div class="label">С положительным ростом/день</div></div>
                <div class="stat-box"><div class="value">${data.total_sessions || 0}</div><div class="label">Сессий (${data.sessions_15m||0}x15М + ${data.sessions_5m||0}x5М)</div>
                    <div class="sub">Период наблюдения: ${obsH.toFixed(0)}ч (${obsDays.toFixed(1)} дн.)</div>
                </div>
                <div class="stat-box"><div class="value dim" style="font-size:14px">${updatedAt}</div><div class="label">Обновлено</div>
                    <div class="sub">${data.computing ? '<span class="yellow">Пересчёт...</span>' : 'Авто: каждый час'}</div>
                </div>
            </div>
            <p class="${vClass}" style="font-size:14px;padding:4px 0">${verdict}</p>
            <div class="controls" style="margin-top:12px;gap:16px">
                <label>Рынок:
                    <select onchange="setStrategyFilter('market', this.value)">
                        <option value="" ${_stratsFilter.market===''?'selected':''}>Все</option>
                        <option value="all" ${_stratsFilter.market==='all'?'selected':''}>Объединённый</option>
                        <option value="15m" ${_stratsFilter.market==='15m'?'selected':''}>Только 15М</option>
                        <option value="5m" ${_stratsFilter.market==='5m'?'selected':''}>Только 5М</option>
                    </select>
                </label>
                <label>Мин. дельта BTC:
                    <select onchange="setStrategyFilter('min_delta', this.value)">
                        <option value="" ${_stratsFilter.min_delta===''?'selected':''}>Все</option>
                        <option value="0" ${_stratsFilter.min_delta==='0'?'selected':''}>0% (все сигналы)</option>
                        <option value="0.005" ${_stratsFilter.min_delta==='0.005'?'selected':''}>0.005%</option>
                        <option value="0.01" ${_stratsFilter.min_delta==='0.01'?'selected':''}>0.01%</option>
                        <option value="0.02" ${_stratsFilter.min_delta==='0.02'?'selected':''}>0.02%</option>
                        <option value="0.05" ${_stratsFilter.min_delta==='0.05'?'selected':''}>0.05%</option>
                        <option value="0.1" ${_stratsFilter.min_delta==='0.1'?'selected':''}>0.1%</option>
                    </select>
                </label>
                <button onclick="refreshStrategies()" style="background:#4fc3f7;color:#0a0a0f;border:none;padding:6px 14px;border-radius:4px;cursor:pointer;font-weight:600;font-size:12px">Пересчитать сейчас</button>
                <span class="dim" style="font-size:11px">Показано: ${data.filtered_count||strats.length} из ${data.total_tested||0}</span>
            </div>
        </div>
    `;
    // Only update header if structure changed, otherwise keep DOM intact
    if (headerEl.dataset.lastHeader !== headerHTML) {
        headerEl.innerHTML = headerHTML;
        headerEl.dataset.lastHeader = headerHTML;
    }

    const dataHTML = `
        ${top10.length ? `
        <div class="card">
            <h3>ТОП-10 стратегий (по суточному приросту банка, Half-Kelly)</h3>
            <p class="dim" style="font-size:11px;margin-bottom:10px">
                Рейтинг = частота сделок/день * EV * Kelly-компаундинг. Учитывает сколько раз в день стратегия сработает, а не только EV одной сделки.
                15М = до 96 окон/день, 5М = до 288 окон/день.
            </p>
            <div id="top-strats">
                ${top10.map((s, i) => `
                <div class="card" style="margin-bottom:8px;padding:12px;${i===0?'border-color:rgba(76,175,80,0.5);background:rgba(76,175,80,0.03)':''}">
                    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
                        <div>
                            <span style="font-size:20px;font-weight:700;color:${s.daily_growth_adj>0?'#4caf50':'#ef5350'};margin-right:8px">#${s.rank}</span>
                            <span class="badge ${s.order_type==='Maker'?'up':'down'}">${s.order_type}</span>
                            <span style="color:#fff;font-weight:600;margin:0 6px">T-${s.t_offset}с</span>
                            <span class="dim">| Δ≥${s.min_delta||0}%</span>
                            <span class="dim">| вход ≤$${s.max_price}</span>
                            <span class="badge" style="background:${s.market==='15m'?'rgba(79,195,247,0.2);color:#4fc3f7':s.market==='5m'?'rgba(255,167,38,0.2);color:#ffa726':'rgba(150,150,150,0.2);color:#aaa'}">${s.market==='all'?'Все':s.market.toUpperCase()}</span>
                        </div>
                        <div style="display:flex;gap:12px;font-size:13px;align-items:center">
                            <span style="font-size:18px;font-weight:700" class="${s.daily_growth_adj>0?'green':'red'}">${s.daily_growth_adj>0?'+':''}${s.daily_growth_adj}%<span class="dim" style="font-size:11px">/день</span></span>
                        </div>
                    </div>
                    <div class="grid-6" style="margin-top:8px;font-size:12px">
                        <div class="stat-box" style="padding:4px"><div class="value" style="font-size:16px">${s.trades_per_day}</div><div class="label">Сделок/день</div></div>
                        <div class="stat-box" style="padding:4px"><div class="value" style="font-size:16px">${s.hit_rate}%</div><div class="label">Попадание</div></div>
                        <div class="stat-box" style="padding:4px"><div class="value ${s.ev_cents>0?'green':'red'}" style="font-size:16px">${s.ev_cents>0?'+':''}${s.ev_cents}ц</div><div class="label">EV/шер</div></div>
                        <div class="stat-box" style="padding:4px"><div class="value" style="font-size:16px">${s.win_rate}%</div><div class="label">Винрейт</div></div>
                        <div class="stat-box" style="padding:4px"><div class="value" style="font-size:16px">${s.kelly}%</div><div class="label">Kelly</div></div>
                        <div class="stat-box" style="padding:4px"><div class="value" style="font-size:16px">$${s.avg_entry}</div><div class="label">Ср.вход (${s.margin}%)</div></div>
                    </div>
                    <div class="progress-bar" style="margin-top:4px"><div class="fill ${s.daily_growth_adj>0?'green':'red'}" style="width:${Math.min(100, Math.abs(s.daily_growth_adj)*10)}%"></div></div>
                    <div style="font-size:11px;color:#666;margin-top:4px">
                        n=${s.n} | уверенность: ${s.confidence||0}% | Sharpe: ${s.sharpe}${s._warning ? ' | <span class="yellow">мало данных — результат может быть overfit</span>' : ` | $100→$${(100*(1+s.daily_growth_adj/100)).toFixed(2)}/день`}
                    </div>
                </div>
                `).join('')}
            </div>
        </div>

        <div class="card">
            <h3>Все стратегии с ростом >0%/день (${profitable.length})</h3>
            <div style="max-height:500px;overflow-y:auto">
            <table>
                <tr>
                    <th>#</th><th>Тип</th><th>Рынок</th><th>T-off, с</th><th>Мин.Δ, %</th><th>Макс.цена, $</th>
                    <th>N, шт</th><th>Попадание, %</th><th>Сделок/день</th><th>WR, %</th><th>Ср.вход, $</th>
                    <th>EV/шер, ц</th><th>Kelly, %</th><th>Sharpe</th><th>Рост, %/день</th><th>$100→нед, $</th>
                </tr>
                ${(profitable.length ? profitable : strats.slice(0,50)).map(s => `<tr style="${s.daily_growth_adj>0?'background:rgba(76,175,80,0.03)':''}">
                    <td>${s.rank}</td>
                    <td><span class="badge ${s.order_type==='Maker'?'up':'down'}">${s.order_type}</span></td>
                    <td><span class="badge" style="background:${s.market==='15m'?'rgba(79,195,247,0.2);color:#4fc3f7':s.market==='5m'?'rgba(255,167,38,0.2);color:#ffa726':'rgba(150,150,150,0.2);color:#aaa'}">${s.market==='all'?'Все':s.market.toUpperCase()}</span></td>
                    <td>T-${s.t_offset}с</td>
                    <td>${s.min_delta||0}%</td>
                    <td>$${s.max_price}</td>
                    <td>${s.n}</td>
                    <td>${s.hit_rate}%</td>
                    <td>${s.trades_per_day}</td>
                    <td class="${s.win_rate>55?'green':s.win_rate<50?'red':''}">${s.win_rate}%</td>
                    <td>$${s.avg_entry}</td>
                    <td class="${s.ev_cents>0?'win':'loss'}">${s.ev_cents}ц</td>
                    <td>${s.kelly}%</td>
                    <td class="${s.sharpe>0.15?'green':s.sharpe>0.05?'yellow':s.sharpe<0?'red':''}">${s.sharpe}</td>
                    <td class="${s.daily_growth_adj>0?'green':'red'}">${s.daily_growth_adj>0?'+':''}${s.daily_growth_adj}%</td>
                    <td>$${(100*Math.pow(1+s.daily_growth_adj/100,7)).toFixed(2)}</td>
                </tr>`).join('')}
            </table>
            </div>
        </div>` : ''}

        ${methodologyCard('strategies')}

        <div class="card" style="display:none">
            <div style="font-size:12px;color:#666;line-height:1.6">
                <b>Размерности и метрики:</b><br>
                • <b>T-offset, с</b> — секунды до конца окна, когда заходим (например 5с = за 5 сек до истечения)<br>
                • <b>Макс.цена, $</b> — максимальная цена токена при входе, $0.95 → маржа ≥5%<br>
                • <b>N, шт</b> — количество сделок в выборке<br>
                • <b>Попадание, %</b> — % сессий где фильтры пройдены = N / всего сессий<br>
                • <b>Сделок/день</b> — проекция = попадание × окон/день (15М=96, 5М=288, все=384)<br>
                • <b>WR, %</b> — win rate, % выигрышных сделок<br>
                • <b>Ср.вход, $</b> — средняя цена токена при входе<br>
                • <b>EV/шер, ц</b> — ожидаемая прибыль на 1 шер в центах<br>
                • <b>Kelly, %</b> — оптимальная доля капитала на сделку (cap 25%)<br>
                • <b>Sharpe</b> — EV ÷ σ(P&L) на сделку. Нормы:<br>
                &nbsp;&nbsp;&nbsp;&nbsp;<span class="red">&lt;0</span> убыточно · <span class="dim">0–0.05</span> слабо · <span class="yellow">0.05–0.15</span> приемлемо · <span class="green">0.15–0.30</span> хорошо · <span class="green">&gt;0.30</span> отлично<br>
                &nbsp;&nbsp;&nbsp;&nbsp;Низкий Sharpe = высокая дисперсия P&L (цена входа скачет $0.80–$0.99). Высокий = стабильные исходы.<br>
                • <b>Рост, %/день</b> — прирост банка при Half-Kelly компаундинге = exp(сделок/д × E[ln(рост)]) − 1<br>
                • <b>$100→нед, $</b> — проекция $100 за 7 дней компаундинга<br><br>
                <b>Период наблюдения:</b> ${obsH.toFixed(0)} часов (${obsDays.toFixed(1)} дней). Минимум 3–5 дней для статистической значимости.
            </div>
        </div>
    `;
    dataEl.innerHTML = dataHTML;
}

async function refreshStrategies() {
    const btn = document.querySelector('#strats-header button');
    if (btn) btn.textContent = 'Пересчёт...';
    await fetch('/api/strategies/refresh', {method:'POST'});
    // Poll until done
    for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 1000));
        await refreshStrategiesData();
        return;
    }
    loadStrategies(); // fallback reload
}

// ============================================================
// ЗАДЕРЖКА
// ============================================================
async function loadLatency() {
    const el = document.getElementById('panel-latency');
    el.innerHTML = '<div class="loading">Замер...</div>';
    try {
        const [lat,hist] = await Promise.all([fetchJSON('/api/latency'),fetchJSON('/api/latency/history')]);
        el.innerHTML = `
            <div class="grid-4">
                <div class="card"><div class="stat-box">
                    <div class="value ${lat.rtt_clob_ms<200?'green':lat.rtt_clob_ms<1000?'yellow':'red'}">${lat.rtt_clob_ms}<span class="dim">мс</span></div>
                    <div class="label">CLOB API</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value">${lat.rtt_polygon_ms}<span class="dim">мс</span></div>
                    <div class="label">Polygon RPC</div>
                </div></div>
                <div class="card"><div class="stat-box">
                    <div class="value">${lat.rtt_gamma_ms}<span class="dim">мс</span></div>
                    <div class="label">Gamma API</div>
                </div></div>
                <div class="card highlight"><div class="stat-box">
                    <div class="value blue">T-${lat.min_safe_t}с</div>
                    <div class="label">Мин. безопасный T-offset</div>
                </div></div>
            </div>
            <div class="card">
                <h3>История задержки CLOB (${hist.length} замеров)</h3>
                <canvas id="lat-chart" height="180"></canvas>
            </div>
            ${methodologyCard('latency')}
        `;
        if (hist.length>1) {
            const canvas=document.getElementById('lat-chart'); const ctx=canvas.getContext('2d');
            const W=canvas.parentElement.clientWidth-32,H=170; canvas.width=W;canvas.height=H;
            const vals=hist.map(h=>h.rtt_clob_ms).filter(v=>v>0); if(!vals.length)return;
            const mx=Math.max(...vals); const pad=30;
            ctx.strokeStyle='#4fc3f7';ctx.lineWidth=1;ctx.beginPath();
            vals.forEach((v,i)=>{const x=pad+(i/(vals.length-1))*(W-2*pad);const y=pad+(1-v/mx)*(H-2*pad);i===0?ctx.moveTo(x,y):ctx.lineTo(x,y);});
            ctx.stroke();
            ctx.fillStyle='#666';ctx.font='10px sans-serif';ctx.textAlign='right';
            ctx.fillText(mx.toFixed(0)+'мс',pad-4,pad+4); ctx.fillText('0',pad-4,H-pad+4);
        }
    } catch(e) { el.innerHTML=`<div class="no-data">Ошибка: ${e.message}</div>`; }
}

// ============================================================
// КОМИССИИ
// ============================================================
function loadFees() {
    const el = document.getElementById('panel-fees');
    el.innerHTML = `
        <div class="card fee-calc">
            <div class="fee-inputs">
                <h3>Калькулятор</h3>
                <label>Цена токена<br><input id="fee-price" type="range" min="0.05" max="0.98" step="0.01" value="0.50" oninput="updateFees()"><br><b id="fee-price-val">$0.50</b></label>
                <label>Шеров<br><input id="fee-shares" type="number" value="5" min="1" max="1000" onchange="updateFees()"></label>
            </div>
            <div id="fee-results" class="fee-result"></div>
        </div>
        ${methodologyCard('fees')}
    `;
    updateFees();
}

async function updateFees() {
    const p = document.getElementById('fee-price').value;
    const sh = document.getElementById('fee-shares').value;
    document.getElementById('fee-price-val').textContent = '$'+(+p).toFixed(2);
    const d = await fetchJSON(`/api/fee-calc?price=${p}&shares=${sh}`);
    document.getElementById('fee-results').innerHTML = `
        <div class="item"><div class="lbl">Комиссия Taker</div><div class="val">$${d.taker_fee.toFixed(4)}</div></div>
        <div class="item"><div class="lbl">Итого (Taker)</div><div class="val">$${d.total_cost_taker.toFixed(4)}</div></div>
        <div class="item"><div class="lbl">Итого (Maker)</div><div class="val">$${d.total_cost_maker.toFixed(4)}</div></div>
        <div class="item"><div class="lbl">Безубыток Taker</div><div class="val">${d.breakeven_taker}%</div></div>
        <div class="item"><div class="lbl">Безубыток Maker</div><div class="val">${d.breakeven_maker}%</div></div>
        <div class="item"><div class="lbl">EV @55% Taker</div><div class="val ${d.ev_at_55pct_taker>0?'green':'red'}">${d.ev_at_55pct_taker}ц</div></div>
        <div class="item"><div class="lbl">EV @55% Maker</div><div class="val ${d.ev_at_55pct_maker>0?'green':'red'}">${d.ev_at_55pct_maker}ц</div></div>
        <div class="item"><div class="lbl">Эфф. ставка</div><div class="val">${(0.072*(1-p)*100).toFixed(2)}%</div></div>
    `;
}

// ============================================================
// EDUCATION — methodology page (Claude-style)
// ============================================================
function loadEducation() {
    const el = document.getElementById('panel-edu');
    if (!el) return;

    // Load MathJax once
    if (!window.MathJax) {
        window.MathJax = {
            tex: { inlineMath: [['$', '$'], ['\\(', '\\)']], displayMath: [['$$', '$$'], ['\\[', '\\]']] },
            chtml: { scale: 1.05 },
            startup: { typeset: false }
        };
        const s = document.createElement('script');
        s.src = 'https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-chtml.js';
        s.async = true;
        document.head.appendChild(s);
    }

    el.innerHTML = `
      <style>
        /* ======================= EDU — Claude-style ======================= */
        #panel-edu{max-width:980px;margin:0 auto;padding:28px 34px 80px;color:#e5e5ea;line-height:1.65;font-size:15px}
        #panel-edu .edu-hero{margin:10px 0 40px;display:flex;align-items:flex-start;gap:22px;padding:26px 28px;background:linear-gradient(135deg,rgba(201,100,66,0.10),rgba(201,100,66,0.02));border:1px solid rgba(201,100,66,0.22);border-radius:14px}
        #panel-edu .edu-hero .edu-hero-icon{flex:0 0 72px;width:72px;height:72px;border-radius:18px;background:linear-gradient(135deg,#c96442,#e39577);display:flex;align-items:center;justify-content:center;font-size:36px}
        #panel-edu .edu-hero h1{margin:0 0 8px;font-size:28px;font-weight:600;letter-spacing:-.02em;color:#f5f5f7}
        #panel-edu .edu-hero p{margin:0;color:#b5b5c0;font-size:14.5px;line-height:1.55}
        #panel-edu h2{margin:46px 0 14px;font-size:22px;font-weight:600;letter-spacing:-.01em;color:#f5f5f7;padding-bottom:8px;border-bottom:1px solid rgba(255,255,255,0.07);display:flex;align-items:center;gap:10px}
        #panel-edu h2 .chapnum{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:9px;background:rgba(201,100,66,0.15);color:#e39577;font-size:14px;font-weight:600;font-variant-numeric:tabular-nums}
        #panel-edu h3{margin:30px 0 10px;font-size:17px;font-weight:600;color:#f0f0f3}
        #panel-edu p{margin:0 0 14px;color:#c8c8d2}
        #panel-edu strong{color:#f5f5f7;font-weight:600}
        #panel-edu code{background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.08);border-radius:4px;padding:1.5px 6px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:13px;color:#e39577}
        #panel-edu ul,#panel-edu ol{margin:0 0 16px;padding-left:24px;color:#c8c8d2}
        #panel-edu li{margin-bottom:6px}
        #panel-edu li::marker{color:#c96442}
        #panel-edu a{color:#e39577}

        /* Callout cards */
        #panel-edu .callout{margin:18px 0;padding:16px 20px;border-radius:10px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.02);display:flex;gap:14px;align-items:flex-start}
        #panel-edu .callout.info{border-color:rgba(79,195,247,0.25);background:rgba(79,195,247,0.05)}
        #panel-edu .callout.warn{border-color:rgba(255,167,38,0.30);background:rgba(255,167,38,0.06)}
        #panel-edu .callout.danger{border-color:rgba(239,83,80,0.30);background:rgba(239,83,80,0.06)}
        #panel-edu .callout.ok{border-color:rgba(76,175,80,0.30);background:rgba(76,175,80,0.06)}
        #panel-edu .callout .ico{flex:0 0 28px;font-size:20px;line-height:1}
        #panel-edu .callout .body{flex:1}
        #panel-edu .callout .body p:last-child{margin-bottom:0}

        /* Formula box */
        #panel-edu .formula{margin:18px 0;padding:14px 20px;background:rgba(255,255,255,0.03);border-left:3px solid #c96442;border-radius:0 8px 8px 0;overflow-x:auto}
        #panel-edu .formula-label{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8b8d96;font-weight:500;margin-bottom:8px}

        /* Step cards */
        #panel-edu .steps{display:flex;flex-direction:column;gap:12px;margin:20px 0}
        #panel-edu .step{display:flex;gap:16px;padding:16px 18px;border:1px solid rgba(255,255,255,0.07);border-radius:10px;background:rgba(255,255,255,0.015);transition:border-color .2s}
        #panel-edu .step:hover{border-color:rgba(201,100,66,0.35)}
        #panel-edu .step .num{flex:0 0 34px;width:34px;height:34px;border-radius:10px;background:linear-gradient(135deg,#c96442,#a04e32);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:15px;font-variant-numeric:tabular-nums}
        #panel-edu .step .title{font-size:15.5px;font-weight:600;color:#f0f0f3;margin-bottom:4px}
        #panel-edu .step .desc{color:#b5b5c0;font-size:14px;line-height:1.55}
        #panel-edu .step code{font-size:12.5px}

        /* Parameter table */
        #panel-edu table.param{width:100%;border-collapse:collapse;margin:16px 0;font-size:13.5px}
        #panel-edu table.param th{text-align:left;padding:10px 14px;color:#8b8d96;font-size:11px;text-transform:uppercase;letter-spacing:.08em;font-weight:500;border-bottom:1px solid rgba(255,255,255,0.08)}
        #panel-edu table.param td{padding:10px 14px;border-bottom:1px solid rgba(255,255,255,0.04);color:#d0d0dc;vertical-align:top}
        #panel-edu table.param tr:last-child td{border-bottom:0}
        #panel-edu table.param td code{font-size:12px}
        #panel-edu table.param td:first-child{color:#f0f0f3;font-weight:500;white-space:nowrap}
        #panel-edu table.param td:nth-child(2){color:#e39577;font-family:ui-monospace,Menlo,monospace;font-size:12.5px;white-space:nowrap}

        /* Figures (mascots) */
        #panel-edu .figure{margin:28px auto;text-align:center}
        #panel-edu .figure img,#panel-edu .figure svg{max-width:100%;height:auto;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,0.35);border:1px solid rgba(255,255,255,0.06)}
        #panel-edu .figure .cap{margin-top:10px;color:#8b8d96;font-size:12.5px;font-style:italic}

        /* Pipeline diagram */
        #panel-edu .pipeline{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin:22px 0}
        #panel-edu .pipeline .pipe{padding:12px 10px;text-align:center;border-radius:8px;border:1px solid rgba(255,255,255,0.08);background:rgba(255,255,255,0.025);font-size:12.5px;position:relative}
        #panel-edu .pipeline .pipe .pi{font-size:22px;display:block;margin-bottom:6px}
        #panel-edu .pipeline .pipe .pt{font-weight:600;color:#f0f0f3;font-size:12.5px;margin-bottom:2px}
        #panel-edu .pipeline .pipe .ps{color:#8b8d96;font-size:11px;line-height:1.4}
        #panel-edu .pipeline .pipe:not(:last-child)::after{content:"→";position:absolute;right:-10px;top:50%;transform:translateY(-50%);color:#c96442;font-weight:600;z-index:2}
        @media(max-width:720px){#panel-edu .pipeline{grid-template-columns:1fr 1fr}#panel-edu .pipeline .pipe:not(:last-child)::after{display:none}}

        /* TOC */
        #panel-edu .toc{margin:24px 0 36px;padding:18px 22px;border:1px solid rgba(255,255,255,0.08);border-radius:10px;background:rgba(255,255,255,0.02)}
        #panel-edu .toc-title{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#8b8d96;font-weight:500;margin-bottom:10px}
        #panel-edu .toc ol{columns:2;column-gap:28px;margin:0;padding-left:20px}
        #panel-edu .toc a{color:#d0d0dc;text-decoration:none;font-size:13.5px}
        #panel-edu .toc a:hover{color:#e39577}

        /* Math display tweak */
        #panel-edu mjx-container{color:#e5e5ea !important}

        /* Badge chips */
        #panel-edu .chip{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:20px;font-size:11.5px;font-weight:500;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.08);color:#d0d0dc;margin-right:6px}
        #panel-edu .chip.orange{background:rgba(201,100,66,0.14);border-color:rgba(201,100,66,0.3);color:#e39577}
        #panel-edu .chip.green{background:rgba(76,175,80,0.14);border-color:rgba(76,175,80,0.3);color:#81c784}
      </style>

      <!-- HERO -->
      <div class="edu-hero">
        <div class="edu-hero-icon">📖</div>
        <div>
          <h1>Методика Sniper Shot — учебник</h1>
          <p>Этот раздел объясняет <strong>как</strong> и <strong>почему</strong> работают боты. Он написан так, как будто вы впервые слышите слова «биржа», «вероятность» и «волатильность» — математика вводится с нуля, формулы даются с объяснением словами. Цель — чтобы после прочтения вы могли спорить с ботом на равных.</p>
          <div style="margin-top:14px">
            <span class="chip">👶 для новичка</span>
            <span class="chip orange">🤖 3 активных бота</span>
            <span class="chip green">🧮 math from scratch</span>
          </div>
        </div>
      </div>

      <!-- TOC -->
      <div class="toc">
        <div class="toc-title">Содержание</div>
        <ol>
          <li><a href="#s1">Что такое Polymarket Up/Down</a></li>
          <li><a href="#s2">Стакан, bid, ask, spread</a></li>
          <li><a href="#s3">Maker и taker — кто платит спред</a></li>
          <li><a href="#s4">Цена = вероятность. Edge и EV</a></li>
          <li><a href="#s5">Логарифмические доходности</a></li>
          <li><a href="#s6">Волатильность и EWMA</a></li>
          <li><a href="#s7">Нормальное распределение и CDF</a></li>
          <li><a href="#s8">GBM-барьер: базовая $P(\text{Up})$</a></li>
          <li><a href="#s9">Logit и сигмоида</a></li>
          <li><a href="#s10">Фичи: откуда берётся «уверенность»</a></li>
          <li><a href="#s11">Блендинг: GBM × фичи (alpha)</a></li>
          <li><a href="#s12">EWMA на самом прогнозе</a></li>
          <li><a href="#s13">Фазы сессии</a></li>
          <li><a href="#s14">Ворота входа</a></li>
          <li><a href="#s15">Режимы выхода</a></li>
          <li><a href="#s16">Жизненный цикл ордера</a></li>
          <li><a href="#s17">Сайзинг: Kelly для скальпера</a></li>
          <li><a href="#s18">Калибровка: Brier и reliability</a></li>
          <li><a href="#s19">Paper vs Live — «честный бумажный» режим</a></li>
          <li><a href="#s20">Риски и ограничения</a></li>
        </ol>
      </div>

      <!-- ==================================================================== -->
      <h2 id="s1"><span class="chapnum">1</span> Что такое Polymarket Up/Down</h2>
      <p>Polymarket — это <strong>биржа предсказаний</strong>. Её отличие от обычной биржи в том, что там торгуются не акции и не криптовалюты, а <strong>контракты на событие</strong>. Типичный контракт: «Цена BTC через 5 минут будет выше, чем сейчас?».</p>
      <p>Каждому событию соответствуют два токена:</p>
      <ul>
        <li><code>UP</code> — «да, цена будет выше»</li>
        <li><code>DOWN</code> — «нет, цена будет ниже или равна»</li>
      </ul>
      <p>В момент экспирации события <strong>один из токенов стоит $1, другой $0</strong>. Всё время до экспирации оба токена свободно торгуются между $0 и $1, и их сумма примерно равна $1 (арбитражное равенство).</p>
      <div class="callout info">
        <div class="ico">💡</div>
        <div class="body">
          <p><strong>Интуиция.</strong> Если вы видите, что <code>UP</code> продают за $0.60, рынок как бы говорит: «вероятность UP — 60%». Купив его по $0.60 и угадав, вы получаете $1 — прибыль $0.40. Ошиблись — теряете $0.60.</p>
        </div>
      </div>

      <h3>Up/Down 5-минутные сессии</h3>
      <p>Конкретно этот бот работает с <strong>Polymarket BTC Up/Down M5</strong> — последовательностью рынков, каждый из которых длится ровно 5 минут. В начале сессии Polymarket фиксирует <code>btc_open</code> (Chainlink-пруф цены BTC). Через 5 минут снова читает цену — <code>btc_close</code>. Если <code>btc_close &gt; btc_open</code> → резолв в UP; иначе DOWN.</p>

      <!-- ==================================================================== -->
      <h2 id="s2"><span class="chapnum">2</span> Стакан, bid, ask, spread</h2>
      <p>Стакан (orderbook) — это список всех заявок на покупку и продажу одного токена. Представьте таблицу:</p>
      <table class="param">
        <tr><th>Сторона</th><th>Цена</th><th>Размер</th></tr>
        <tr><td>ASK (продают)</td><td>$0.62</td><td>50 токенов</td></tr>
        <tr><td>ASK (продают)</td><td>$0.61</td><td>100 токенов</td></tr>
        <tr><td>BID (покупают)</td><td>$0.59</td><td>80 токенов</td></tr>
        <tr><td>BID (покупают)</td><td>$0.58</td><td>200 токенов</td></tr>
      </table>
      <ul>
        <li><strong>best bid</strong> = $0.59 — максимальная цена, по которой кто-то готов <em>купить</em> прямо сейчас.</li>
        <li><strong>best ask</strong> = $0.61 — минимальная цена, по которой кто-то готов <em>продать</em> прямо сейчас.</li>
        <li><strong>spread</strong> = ask − bid = $0.02 — «комиссия рынка» за немедленное исполнение.</li>
        <li><strong>mid</strong> = (ask + bid) / 2 = $0.60 — теоретическая «справедливая» цена.</li>
      </ul>
      <p>Если вы хотите <em>купить сейчас же</em>, вы платите ask ($0.61). Если готовы ждать — ставите свой bid и, возможно, кто-то согласится продать вам по нему.</p>

      <!-- ==================================================================== -->
      <h2 id="s3"><span class="chapnum">3</span> Maker и taker — кто платит спред</h2>
      <p>Два способа попасть в сделку:</p>
      <div class="steps">
        <div class="step">
          <div class="num">T</div>
          <div><div class="title">Taker — «забираю сейчас»</div>
            <div class="desc">Вы соглашаетесь на чью-то существующую заявку. Покупаете по ask, продаёте по bid. Платите spread — у вас <em>сразу</em> минус $0.02 на токен (в нашем примере). Плюс — точно и мгновенно исполнено.</div>
          </div>
        </div>
        <div class="step">
          <div class="num">M</div>
          <div><div class="title">Maker — «ставлю свою цену»</div>
            <div class="desc">Вы ставите лимитную заявку между bid и ask (например на $0.595). Ждёте, пока кто-нибудь её <em>возьмёт</em>. Если дождались — купили <em>с экономией</em> $0.015 против ask. Минус — заявку может и не взять никто (особенно если рынок пошёл против).</div>
          </div>
        </div>
      </div>
      <div class="callout warn">
        <div class="ico">⚠️</div>
        <div class="body">
          <p>Скальпер-бот использует taker-только (FOK, fill-or-kill): нужна гарантия исполнения по известной цене. Maker-only стратегии у Polymarket работают, но на M5-рынках их сложно настроить из-за коротких окон.</p>
        </div>
      </div>

      <!-- ==================================================================== -->
      <h2 id="s4"><span class="chapnum">4</span> Цена = вероятность. Edge и EV</h2>
      <p>Ключевая связка:</p>
      <div class="formula">
        <div class="formula-label">Implied probability</div>
        $$ p_{\text{market}} = \text{price}_\text{ask} $$
      </div>
      <p>На бинарных рынках с выплатой $1 <strong>цена токена — это и есть вероятность события, в которую верит рынок</strong>. Если мы думаем, что настоящая вероятность выше, у нас есть преимущество.</p>

      <div class="formula">
        <div class="formula-label">Edge (преимущество)</div>
        $$ \text{edge} = p_{\text{our}} - p_{\text{ask}} $$
      </div>
      <p>Например, рынок: UP ask = $0.55 (рынок думает «55%»). Наша модель: $p_\text{up} = 0.63$ (63%). Edge = +0.08 — мы считаем, что UP на 8 пунктов недооценён.</p>

      <div class="formula">
        <div class="formula-label">Expected Value — ожидаемая выплата на $1 ставки</div>
        $$ EV = p_{\text{our}} \cdot 1 + (1 - p_{\text{our}}) \cdot 0 - p_{\text{ask}} = p_{\text{our}} - p_{\text{ask}} = \text{edge} $$
      </div>
      <p>То есть: <strong>edge = EV на единицу капитала</strong>. Положительный edge → в среднем на дистанции игра выигрышная. Отрицательный → казино.</p>
      <div class="callout info">
        <div class="ico">🎯</div>
        <div class="body"><p>Без edge торговать бессмысленно. Вся задача бота — находить моменты, где edge ≥ заранее заданного порога (в настройках это <code>entry_edge_min</code>, обычно ≥ 4%).</p></div>
      </div>

      <!-- ==================================================================== -->
      <h2 id="s5"><span class="chapnum">5</span> Логарифмические доходности</h2>
      <p>Цены меняются мультипликативно: если BTC вырос с $100k до $101k, это «+1%». Но математикам удобнее работать не с процентами, а с <strong>логарифмом отношения цен</strong>:</p>
      <div class="formula">
        $$ r_t = \ln\!\left(\frac{P_t}{P_{t-1}}\right) $$
      </div>
      <p>Почему:</p>
      <ul>
        <li><strong>Сложение вместо умножения.</strong> $\ln(P_T/P_0) = \sum_t r_t$. Годовую доходность можно получить суммой дневных лог-доходностей — без компаундинга.</li>
        <li><strong>Симметричность.</strong> «Вырос на 1%, потом упал на 1%» — не ноль в процентах (останется 99.99%), но в логах это действительно ≈0.</li>
        <li><strong>Ближе к нормальному распределению.</strong> Эмпирически $r_t$ для криптовалют неплохо приближается гауссианой — что критично для следующих глав.</li>
      </ul>

      <!-- ==================================================================== -->
      <h2 id="s6"><span class="chapnum">6</span> Волатильность и EWMA</h2>
      <p>Волатильность $\sigma$ — это <strong>стандартное отклонение лог-доходностей</strong>, то есть «насколько сильно BTC обычно скачет за промежуток времени». Если $\sigma = 0.02$ (2%) за минуту, значит типичное движение за минуту — 2% в любую сторону.</p>
      <p>Проблема: волатильность не константа. Утром тихо, ночью штормит. Старая классика — «скользящее среднее» (average over last N ticks) — плохо реагирует на резкие смены режима. Решение — <strong>EWMA</strong> (exponentially weighted moving average), он же RiskMetrics-стандарт:</p>

      <div class="formula">
        <div class="formula-label">EWMA дисперсии</div>
        $$ \sigma^2_t = \lambda \cdot \sigma^2_{t-1} + (1 - \lambda) \cdot r_t^2 $$
      </div>
      <p>Каждый новый тик прибавляет к «памяти» долю $(1-\lambda)$ своего квадрата, а старое «забывается» с коэффициентом $\lambda$. Чем ближе $\lambda$ к 1, тем «медленнее» оценка реагирует:</p>
      <table class="param">
        <tr><th>λ</th><th>Полупериод</th><th>Интерпретация</th></tr>
        <tr><td>0.94</td><td>~11 тиков</td><td>RiskMetrics-стандарт, используем для σ BTC</td></tr>
        <tr><td>0.88</td><td>~5 тиков</td><td>Быстрее, используем для сглаживания P(Up)</td></tr>
        <tr><td>0.80</td><td>~3 тика</td><td>Очень чувствителен, шумный</td></tr>
      </table>

      <div class="formula">
        <div class="formula-label">Годовая σ (при тиках 1 Гц)</div>
        $$ \sigma_\text{year} = \sqrt{\sigma^2_t} \cdot \sqrt{365 \cdot 24 \cdot 3600} $$
      </div>
      <p>Это «приведение к годовой шкале» нужно, чтобы подставить σ в формулу GBM (следующая глава), где время измеряется в долях года.</p>

      <!-- ==================================================================== -->
      <h2 id="s7"><span class="chapnum">7</span> Нормальное распределение и CDF</h2>
      <p>Если лог-доходности подчиняются нормальному закону с матожиданием 0 и стандартным отклонением σ — это записывается $r \sim \mathcal{N}(0, \sigma^2)$. График — знаменитая «колокольчик»-кривая.</p>
      <p>CDF (cumulative distribution function), обозначается $N(x)$ или $\Phi(x)$, отвечает на вопрос:</p>
      <div class="callout info">
        <div class="ico">🔔</div>
        <div class="body"><p>«Какова вероятность, что случайная величина $r$ окажется <em>меньше</em> заданного числа $x$?»</p></div>
      </div>
      <p>Пример: $N(0) = 0.5$ (50% наблюдений меньше среднего), $N(1.96) \approx 0.975$ (97.5% меньше 1.96σ), $N(-1.96) \approx 0.025$.</p>
      <p>В Питоне: <code>scipy.stats.norm.cdf(x)</code>. Бот использует это, чтобы превратить «на сколько σ сейчас BTC отстоит от таргета» → «вероятность, что он дойдёт».</p>

      <!-- ==================================================================== -->
      <h2 id="s8"><span class="chapnum">8</span> GBM-барьер: базовая $P(\text{Up})$</h2>
      <p>Модель <strong>Geometric Brownian Motion</strong> (геометрическое броуновское движение) — классическое школьное приближение цены актива:</p>
      <div class="formula">
        $$ \ln P_{t+\tau} \approx \ln P_t + \mu \tau + \sigma \sqrt{\tau} \cdot Z, \quad Z \sim \mathcal{N}(0,1) $$
      </div>
      <p>Словами: через время τ лог-цена будет равна текущей плюс дрейф μ плюс случайная нормальная шумовая добавка, усиленная волатильностью. Для коротких окон (5 минут) μ≈0 — дрейф теряется на фоне шума.</p>
      <p>Нас интересует: какова вероятность того, что через оставшееся время сессии $\tau_\text{left}$ BTC будет <em>выше</em> таргета $K$ = <code>btc_open</code>?</p>

      <div class="formula">
        <div class="formula-label">GBM P(Up) — «базовая» вероятность Пророка</div>
        $$ p_\text{base} = P(P_{t+\tau_\text{left}} > K) = N\!\left( \frac{\ln(P_t / K)}{\sigma \sqrt{\tau_\text{left}}} \right) $$
      </div>
      <p>Разберём по кусочкам:</p>
      <ul>
        <li>$\ln(P_t/K)$ — «на сколько % мы уже выше/ниже таргета» в логах. Если BTC на уровне открытия, числитель = 0.</li>
        <li>$\sigma\sqrt{\tau_\text{left}}$ — «размер типичного скачка за оставшееся время». Чем меньше времени — тем меньше успеем пройти.</li>
        <li>Отношение — <strong>«число стандартных отклонений»</strong> (z-score) расстояния до таргета.</li>
        <li>$N(\cdot)$ превращает z-score в вероятность.</li>
      </ul>
      <div class="callout info">
        <div class="ico">📐</div>
        <div class="body"><p><strong>Интуиция.</strong> BTC на 0.3σ выше открытия за 30с до конца: p_base ≈ N(0.3) ≈ 62%. BTC ровно на открытии: p_base = N(0) = 50%. BTC на 1σ ниже и 4 минуты ещё впереди: вероятность вернуться ≈ N(−0.5) ≈ 31%.</p></div>
      </div>

      <!-- ==================================================================== -->
      <h2 id="s9"><span class="chapnum">9</span> Logit и сигмоида</h2>
      <p>В бот встроен механизм «подкрутки» базовой p_base на основании дополнительных сигналов (фич). Делается это через <strong>logit-пространство</strong>, где вероятности удобно складывать.</p>

      <div class="formula">
        <div class="formula-label">Logit ↔ probability</div>
        $$ \text{logit}(p) = \ln\frac{p}{1-p}, \qquad p = \sigma(z) = \frac{1}{1 + e^{-z}} $$
      </div>
      <p>logit превращает вероятность [0..1] в «шансы» от −∞ до +∞. Сигмоида $\sigma(\cdot)$ — обратная операция.</p>
      <ul>
        <li>$p = 0.5 \Leftrightarrow \text{logit} = 0$ (нейтрально)</li>
        <li>$p = 0.73 \Leftrightarrow \text{logit} = +1$ (на 1 «balloc» в пользу UP)</li>
        <li>$p = 0.12 \Leftrightarrow \text{logit} = -2$</li>
      </ul>
      <div class="callout info">
        <div class="ico">➕</div>
        <div class="body"><p>Логиты <strong>складываются</strong>: если фича A даёт +0.3 к логиту, а фича B даёт +0.5, итоговый вклад — +0.8. Потом сигмоида возвращает в вероятность. Это называется <strong>логистической регрессией</strong> — базовая модель ML.</p></div>
      </div>

      <!-- ==================================================================== -->
      <h2 id="s10"><span class="chapnum">10</span> Фичи: откуда берётся «уверенность»</h2>
      <p>Пророк использует 5 «внешних» сигналов, каждый конвертируется в нормированное число и затем — в logit-вклад. Все фичи можно вкл/выкл и настроить веса в UI.</p>
      <table class="param">
        <tr><th>Фича</th><th>Что меряет</th><th>Источник</th></tr>
        <tr><td>btc_imbalance</td><td>Перевес заявок на покупку/продажу в стакане BTC на Binance (если много бидов → toward UP)</td><td>Binance depth</td></tr>
        <tr><td>btc_cvd</td><td>Cumulative Volume Delta: суммарная разница между агрессивными покупками и продажами за окно. Грубо — кто «стучит по рынку» сильнее</td><td>Binance trades stream</td></tr>
        <tr><td>funding_rate</td><td>Ставка фандинга на перпетуалах: положительная = лонги платят шортам = рынок перекошен в лонг</td><td>Binance futures</td></tr>
        <tr><td>basis</td><td>Разница фьючерс − спот. Положительный → бычий перекос</td><td>Binance futures/spot</td></tr>
        <tr><td>pm_depth</td><td>Микроструктура стакана на самой Polymarket (тоньше сигнал)</td><td>Polymarket CLOB</td></tr>
      </table>

      <div class="formula">
        <div class="formula-label">Вклад фичи $i$ в общий logit</div>
        $$ \Delta z_i = w_i \cdot f_i $$
      </div>
      <p>$w_i$ — вес (задаётся в UI, от 0 до 2), $f_i$ — нормализованное значение фичи (обычно −1..+1). Все $\Delta z_i$ суммируются и прибавляются к logit(p_base).</p>

      <!-- ==================================================================== -->
      <h2 id="s11"><span class="chapnum">11</span> Блендинг: GBM × фичи (alpha)</h2>
      <p>GBM даёт «формульную» вероятность, но там нулевой дрейф и гауссовское приближение. Фичи несут информацию, которой в GBM нет. Нужен разумный компромисс:</p>
      <div class="formula">
        <div class="formula-label">Блендинг в logit-пространстве</div>
        $$ \text{logit}(p_\text{final}) = \text{logit}(p_\text{base}) + \alpha \cdot \sum_i w_i f_i $$
      </div>
      <p>$\alpha$ (alpha) — <strong>коэффициент доверия к фичам</strong>. Рассчитывается динамически:</p>
      <ul>
        <li>Если сессия только началась, фичи могут «не схватить» режим — α маленькое.</li>
        <li>По мере накопления истории и подтверждения моделью α растёт, но обычно не превышает 0.3–0.5.</li>
        <li>Видно на дашборде в строке «базовый GBM: X% · α=0.Y».</li>
      </ul>
      <p>Итог: Пророк никогда не отказывается от GBM-приора целиком, он только «подправляется» фичами.</p>

      <!-- ==================================================================== -->
      <h2 id="s12"><span class="chapnum">12</span> EWMA на самом прогнозе</h2>
      <p>После блендинга получается сырой $p_\text{blended}$. Он обновляется каждую секунду и может дрожать из-за шума в фичах. Чтобы пороги гейтов (<code>p_entry_min</code>, <code>flip_p_threshold</code>) не срабатывали на мгновенные подёргивания — применяется второй EWMA:</p>
      <div class="formula">
        $$ p_\text{smoothed}(t) = \lambda \cdot p_\text{smoothed}(t-1) + (1-\lambda) \cdot p_\text{blended}(t) $$
      </div>
      <p>Дефолт λ = 0.88 — полупериод ~5 секунд. В предсказаниях сохраняются обе версии (p_raw и p_up), но все решения бот принимает по сглаженной.</p>

      <!-- ==================================================================== -->
      <h2 id="s13"><span class="chapnum">13</span> Фазы сессии</h2>
      <p>5-минутная сессия разбита на 4 фазы, в каждой у бота своё поведение:</p>
      <table class="param">
        <tr><th>Фаза</th><th>Время</th><th>Действия</th></tr>
        <tr><td><strong>observe</strong></td><td>0–60 с</td><td>Смотрим рынок, не торгуем. Набираем историю для фич и σ.</td></tr>
        <tr><td><strong>main</strong></td><td>60–180 с</td><td>Основное окно входа. Можем открыть позицию при выполнении всех гейтов.</td></tr>
        <tr><td><strong>revise</strong></td><td>180–240 с</td><td>Поздний вход. Edge должен быть больше (риск не успеть).</td></tr>
        <tr><td><strong>frozen</strong></td><td>240–300 с</td><td>Ничего не делаем — держим или ждём резолва. За 1 с до конца — settle.</td></tr>
      </table>

      <!-- ==================================================================== -->
      <h2 id="s14"><span class="chapnum">14</span> Ворота входа</h2>
      <p>Прежде чем открыть позицию, бот проверяет набор условий-«ворот». Сделка разрешается, <strong>только если ВСЕ ворота true</strong>:</p>
      <table class="param">
        <tr><th>Ворото</th><th>Правило</th><th>Смысл</th></tr>
        <tr><td><code>p_min</code></td><td>$p_\text{our} \geq 0.58$</td><td>Не открываем позицию при маргинальной уверенности.</td></tr>
        <tr><td><code>entry_edge_min</code></td><td>$p_\text{our} - \text{ask} \geq 0.04$</td><td>Ожидаемое преимущество хотя бы +4 п.п.</td></tr>
        <tr><td><code>max_spread</code></td><td>ask − bid $\leq 0.03$</td><td>Неликвид → нельзя будет закрыться без убытков.</td></tr>
        <tr><td><code>price_band</code></td><td>$0.20 \leq \text{ask} \leq 0.80$</td><td>Не торгуем «лотерейные» крайности, где edge иллюзорен.</td></tr>
        <tr><td><code>min_target_delta</code></td><td>$\left| \dfrac{P_t}{K} - 1 \right| \geq 0.05\%$</td><td>Если BTC в нуле к открытию — исход становится монеткой. Пропускаем.</td></tr>
      </table>

      <!-- ==================================================================== -->
      <h2 id="s15"><span class="chapnum">15</span> Режимы выхода</h2>
      <p>После входа бот каждую секунду решает, не пора ли закрыться. Есть 4 стратегии:</p>
      <div class="steps">
        <div class="step"><div class="num">1</div><div>
          <div class="title">hold — «купил и жди»</div>
          <div class="desc">Никаких досрочных выходов. Позиция резолвится по факту экспирации маркета. Максимальный edge, максимальный риск.</div>
        </div></div>
        <div class="step"><div class="num">2</div><div>
          <div class="title">tp_sl — take-profit / stop-loss</div>
          <div class="desc">Закрываемся при $\text{pnl} \geq +\text{TP}$ или $\leq -\text{SL}$. Режет хвосты, но игнорирует сигнал модели.</div>
        </div></div>
        <div class="step"><div class="num">3</div><div>
          <div class="title">flip — «выход по развороту модели»</div>
          <div class="desc">Если после минимального холда $p_\text{our}$ упало ниже <code>flip_p_threshold</code> (≈0.45) — закрываемся. Модель «передумала» — верим ей.</div>
        </div></div>
        <div class="step"><div class="num">4</div><div>
          <div class="title">hybrid — всё сразу (дефолт)</div>
          <div class="desc">По приоритету: TP/SL → flip → early-exit. Страхуемся с нескольких сторон.</div>
        </div></div>
      </div>

      <!-- ==================================================================== -->
      <h2 id="s16"><span class="chapnum">16</span> Жизненный цикл ордера</h2>
      <p>Когда бот принял решение войти, он формирует заявку и отправляет её через VPN-прокси на Polymarket CLOB (Central Limit Order Book).</p>
      <div class="pipeline">
        <div class="pipe"><span class="pi">🎯</span><div class="pt">Decision</div><div class="ps">гейты ok, сигнал есть</div></div>
        <div class="pipe"><span class="pi">📤</span><div class="pt">Submit</div><div class="ps">FOK taker по ask</div></div>
        <div class="pipe"><span class="pi">⏳</span><div class="pt">Pending</div><div class="ps">ждём подтверждение</div></div>
        <div class="pipe"><span class="pi">✅</span><div class="pt">Filled</div><div class="ps">позиция открыта</div></div>
        <div class="pipe"><span class="pi">📦</span><div class="pt">Settle</div><div class="ps">payout $1/$0</div></div>
      </div>
      <p><strong>FOK (Fill-Or-Kill)</strong>: «исполни всё сразу или отмени». Без частичных филлов — важно для учёта PnL.</p>
      <p><strong>GTC maker</strong>: «Good-Till-Cancelled» — лимитная заявка, живёт в стакане до явной отмены. Используется для exit-maker.</p>
      <p>Если ордер в <code>pending</code> дольше 10 секунд — бот его отменяет и считает сделку пропущенной.</p>

      <!-- ==================================================================== -->
      <h2 id="s17"><span class="chapnum">17</span> Сайзинг: Kelly для скальпера</h2>
      <p>Знать «куда» входить — половина дела. Вторая — «сколько». Ставить слишком мало → EV копеечный. Слишком много → одна серия неудач разоряет. Критерий Келли даёт <em>оптимальный</em> размер ставки на дистанции:</p>
      <div class="formula">
        <div class="formula-label">Kelly для бинарной ставки с выплатой $1</div>
        $$ f^* = \frac{p - \text{ask}}{1 - \text{ask}} = \frac{\text{edge}}{1 - \text{ask}} $$
      </div>
      <p>$f^*$ — доля банка в ставку. В жизни это слишком агрессивно (малейшая ошибка в $p$ → overbet). Поэтому используется <strong>fractional Kelly</strong>: берём $0.25 \cdot f^*$ или $0.5 \cdot f^*$.</p>
      <table class="param">
        <tr><th>p</th><th>ask</th><th>Full Kelly f*</th><th>Quarter Kelly</th></tr>
        <tr><td>0.63</td><td>0.55</td><td>17.8%</td><td>~4.4%</td></tr>
        <tr><td>0.60</td><td>0.50</td><td>20.0%</td><td>~5.0%</td></tr>
        <tr><td>0.70</td><td>0.60</td><td>25.0%</td><td>~6.3%</td></tr>
      </table>
      <div class="callout warn">
        <div class="ico">🛡️</div>
        <div class="body"><p>В текущей версии Пророка используется фиксированный <code>trade_size</code> (число шеров). Kelly применяется в Scalper LIVE. Причина: для Пророка ключевой риск — miscalibration модели, и Kelly на заведомо неточном $p$ — выстрел себе в ногу.</p></div>
      </div>

      <!-- ==================================================================== -->
      <h2 id="s18"><span class="chapnum">18</span> Калибровка: Brier и reliability</h2>
      <p>Модель может быть «острой» (часто выдаёт 0.8, 0.9) — но это ничего не говорит о её правоте. Нужна метрика <strong>калибровки</strong>: совпадают ли прогнозы с реальными частотами.</p>

      <h3>Brier Score</h3>
      <div class="formula">
        $$ B = \frac{1}{N} \sum_i (p_i - y_i)^2, \quad y_i \in \{0, 1\} $$
      </div>
      <p>Усреднённый квадрат ошибки прогноза. Идеал — 0 (мы всегда правы). Случайный бросок монетки = 0.25. Цель Пророка на M5 — $B \leq 0.22$ (лучше монетки, но не намного — рынок близок к эффективности).</p>

      <h3>Reliability diagram</h3>
      <p>Сессии делятся на 10 бинов по предсказанной вероятности (0–10%, 10–20%, …, 90–100%). В каждом бине считается фактическая частота исходов UP. Идеальная калибровка — диагональ (бар бина «60–70%» должен иметь высоту ≈0.65). Видно на странице Пророка ниже графика прогноза.</p>

      <!-- ==================================================================== -->
      <h2 id="s19"><span class="chapnum">19</span> Paper vs Live — «честный бумажный» режим</h2>
      <p>Paper-торговля симулирует сделки без реальных денег. Но наивная симуляция обманывает: бот всегда получает идеальную цену, без spread, без проскальзывания, без fee.</p>
      <p>В боевом бою появляются 10 факторов, которые съедают paper-преимущество:</p>
      <ol>
        <li>Maker-заявка не всегда исполняется (дефолт: 60% вероятность).</li>
        <li>Фактическая цена — ask, а не mid.</li>
        <li>Fee на Polymarket (≈2% от объёма на каждую ногу).</li>
        <li>Network latency.</li>
        <li>Partial fills (в FOK избегаем, но в GTC — норма).</li>
        <li>Adverse selection: лучшие цены исчезают как раз перед нашей заявкой.</li>
        <li>Order rejection (insufficient balance, market closed).</li>
        <li>Bid-ask прыгает между тиками.</li>
        <li>Гэпы на резолве.</li>
        <li>Общая неликвидность: крупный размер двигает рынок.</li>
      </ol>
      <p>Поэтому в скальпере есть флаг <code>honest_paper</code>, который моделирует пункты 1–3: вероятность maker-fill 60%, цены всегда по ask/bid, 2% комиссия на обе ноги. Так результаты paper и live сравнимы.</p>

      <!-- ==================================================================== -->
      <h2 id="s20"><span class="chapnum">20</span> Риски и ограничения</h2>
      <div class="callout danger">
        <div class="ico">⚠️</div>
        <div class="body">
          <p><strong>Модельные.</strong> GBM — упрощение. BTC имеет fat tails, jumps (мгновенные прыжки на новостях), режимы flash-crash. Формульная вероятность может быть сильно оптимистичной в спокойный рынок и сильно пессимистичной в шторм.</p>
        </div>
      </div>
      <div class="callout danger">
        <div class="ico">⚠️</div>
        <div class="body">
          <p><strong>Технические.</strong> VPN-прокси, аиохттп-сессии, блокчейн-задержки. Любой компонент может отпасть между decision и fill. Бот логирует каждый шаг, но «пропала связь в критический момент» — реальный риск.</p>
        </div>
      </div>
      <div class="callout danger">
        <div class="ico">⚠️</div>
        <div class="body">
          <p><strong>Smart-contract.</strong> Polymarket — DeFi. Код контрактов аудитирован, но не безупречен. Средства хранятся на on-chain кошельке, ключи — у пользователя. Компрометация кошелька = тотальная потеря.</p>
        </div>
      </div>
      <div class="callout danger">
        <div class="ico">⚠️</div>
        <div class="body">
          <p><strong>Регуляторный.</strong> Polymarket не работает из ряда юрисдикций без VPN. Легальный статус в вашей стране — ваша ответственность.</p>
        </div>
      </div>
      <div class="callout ok">
        <div class="ico">✅</div>
        <div class="body">
          <p><strong>Итог.</strong> Sniper Shot — это <em>исследовательский инструмент</em>. Модель простая, edge маленький, но честный; все допущения задокументированы здесь. Торговать на нём — осознанный выбор с пониманием выше перечисленных рисков.</p>
        </div>
      </div>

      <div style="margin-top:48px;padding-top:22px;border-top:1px solid rgba(255,255,255,0.06);text-align:center;color:#6b6b80;font-size:12.5px">
        Sniper Shot · методология v2.0 · <span style="color:#e39577">🎯</span> happy hunting
      </div>
    `;

    // Typeset MathJax after content is in DOM
    const tryTypeset = () => {
        if (window.MathJax && window.MathJax.typesetPromise) {
            window.MathJax.typesetPromise([el]).catch(e => console.warn('MathJax typeset error:', e));
        } else {
            setTimeout(tryTypeset, 200);
        }
    };
    tryTypeset();
}
