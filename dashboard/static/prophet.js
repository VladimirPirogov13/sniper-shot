/* Prophet BTC M5 — dashboard panel (Claude-styled).
 *
 * Exposes:
 *   window.loadProphetBtcM5(panelEl)       — called by app.js on nav click
 *   window.unloadProphetBtcM5()            — called when user leaves the panel
 *
 * Self-contained: owns its refresh timer, DOM, event handlers. Uses the
 * existing .cl-* design tokens from style.css; adds only .pr-* classes for
 * prophet-specific bits (reliability diagram, prediction sparkline).
 */

(function () {
  "use strict";

  const STATE_URL = "/api/prophet/btc/m5/state";
  const PRED_URL = "/api/prophet/btc/m5/predictions?n=360";
  const CAL_URL = "/api/prophet/btc/m5/calibration?limit=30";
  const TRADES_URL = "/api/prophet/btc/m5/trades?limit=80";

  let timer = null;
  let calibrationTimer = null;
  let lastConfigSnapshot = null;
  let panelEl = null;

  function fmt(v, d = 2, dash = "—") {
    if (v === null || v === undefined || Number.isNaN(v)) return dash;
    return Number(v).toFixed(d);
  }
  function pct(v, d = 1) {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    return (Number(v) * 100).toFixed(d) + "%";
  }
  function sign(v, d = 2) {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    const s = Number(v) >= 0 ? "+" : "";
    return s + Number(v).toFixed(d);
  }
  async function jget(url) {
    const r = await fetch(url + (url.includes("?") ? "&" : "?") + "_t=" + Date.now());
    if (!r.ok) throw new Error(r.status);
    return r.json();
  }
  async function jpost(url, body) {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : "{}",
    });
    return r.json();
  }

  // ---------------------------------------------------------------- renderers

  function renderHero(s, c) {
    const p = s.last_prediction || {};
    const phase = s.session_phase || "—";
    const phaseColor =
      phase === "main" ? "var(--accent)" :
      phase === "revise" ? "#d8a05c" :
      phase === "frozen" ? "#6f7380" :
      phase === "observe" ? "#7d8a8f" : "#4b4e57";

    const pUp = p.p_up != null ? Number(p.p_up) : null;
    const pBar = pUp != null ? (pUp * 100).toFixed(0) : 50;
    const timeLeft = p.time_left != null ? Math.round(p.time_left) + "s" : "—";
    const paper = (c.paper_mode !== false);

    return `
      <div class="cl-card pr-hero">
        <div class="pr-hero-row">
          <div>
            <div class="cl-k">Пророк · BTC · M5</div>
            <h2 class="pr-title">Прогноз <span class="pr-p">${pUp != null ? (pUp * 100).toFixed(1) + "%" : "—"}</span></h2>
            <div class="cl-k" style="margin-top:2px">базовый GBM: ${pct(p.p_base, 1)} · α=${fmt(p.alpha, 2)}</div>
          </div>
          <div class="pr-hero-chips">
            <span class="cl-chip" style="background:${phaseColor};color:#1a1b1f">phase: ${phase}</span>
            <span class="cl-chip">T−${timeLeft}</span>
            <span class="cl-chip ${paper ? 'cl-chip-paper' : 'cl-chip-live'}">${paper ? 'PAPER' : 'LIVE'}</span>
            <span class="cl-chip">${c.enabled ? 'ON' : 'OFF'}</span>
          </div>
        </div>
        <div class="pr-bar">
          <div class="pr-bar-up" style="width:${pBar}%"></div>
          <div class="pr-bar-mark" style="left:50%"></div>
        </div>
        <div class="pr-bar-legend">
          <span>Down</span>
          <span>50/50</span>
          <span>Up</span>
        </div>
        <div class="pr-actions">
          <button class="cl-btn" data-action="toggle">${c.enabled ? 'Остановить' : 'Запустить'}</button>
          <button class="cl-btn ${paper ? 'cl-btn-primary' : ''}" data-action="paper">Paper</button>
          <button class="cl-btn ${!paper ? 'cl-btn-danger' : ''}" data-action="live">Go LIVE</button>
          <button class="cl-btn" data-action="calibrate">Пересчитать калибровку</button>
          <button class="cl-btn cl-btn-danger" data-action="reset-counters" title="Обнулить счётчики сделок, PnL и журнал">Сбросить счётчики</button>
        </div>
      </div>`;
  }

  function renderPosition(s) {
    if (!s.position_side) {
      return `<div class="cl-card pr-pos-empty">
        <div class="cl-card-title">Позиция</div>
        <div class="cl-empty">нет открытой позиции</div>
      </div>`;
    }
    const side = s.position_side;
    const qty = Number(s.position_qty || 0);
    const avg = Number(s.position_avg_price || 0);
    return `
      <div class="cl-card">
        <div class="cl-card-title">Позиция</div>
        <div class="pr-kpi-grid">
          <div><div class="cl-k">Сторона</div><div class="cl-v cl-${side === 'up' ? 'up' : 'down'}">${side.toUpperCase()}</div></div>
          <div><div class="cl-k">Кол-во</div><div class="cl-v">${fmt(qty, 2)}</div></div>
          <div><div class="cl-k">Средняя</div><div class="cl-v">$${fmt(avg, 3)}</div></div>
          <div><div class="cl-k">Инвестировано</div><div class="cl-v">$${fmt(qty * avg, 2)}</div></div>
        </div>
      </div>`;
  }

  function renderContributions(p) {
    if (!p || !p.contributions) {
      return `<div class="cl-card pr-contrib-card"><div class="cl-card-title">Вклады фичей</div><div class="cl-empty">нет данных</div></div>`;
    }
    const maxBar = 1.5;  // logit contribution that maps to full half-width
    const rows = Object.keys(p.contributions).map(k => {
      const contrib = Number(p.contributions[k] || 0);
      const raw = Number((p.features || {})[k] || 0);
      const halfPct = Math.min(50, (Math.abs(contrib) / maxBar) * 50);
      const color = contrib > 0 ? "#6b9d6b" : contrib < 0 ? "#c96442" : "#3a3c44";
      // Fill sits on one side of the midline:
      //   positive  → starts at 50%, grows right
      //   negative  → ends   at 50%, grows left
      const fillStyle = contrib >= 0
        ? `left:50%;width:${halfPct}%;background:${color}`
        : `right:50%;width:${halfPct}%;background:${color}`;
      return `
        <div class="pr-feat-row">
          <div class="pr-feat-name">${k}</div>
          <div class="pr-feat-raw">${sign(raw, 2)}</div>
          <div class="pr-feat-bar">
            <div class="pr-feat-mid"></div>
            <div class="pr-feat-fill" style="${fillStyle}"></div>
          </div>
          <div class="pr-feat-contrib" style="color:${color}">${sign(contrib, 3)}</div>
        </div>`;
    }).join("");
    return `
      <div class="cl-card pr-contrib-card">
        <div class="cl-card-title">Вклады фичей в logit(P)</div>
        <div class="pr-feat-hdr">
          <div></div><div>raw</div><div class="pr-feat-axis"><span>−</span><span>0</span><span>+</span></div><div>Δ logit</div>
        </div>
        ${rows}
      </div>`;
  }

  function renderEdge(s, p) {
    if (!p) return "";
    const pUp = Number(p.p_up || 0);
    const pDown = 1 - pUp;
    const upAsk = Number(p.up_ask || 0);
    const downAsk = Number(p.down_ask || 0);
    const edgeUp = upAsk ? (pUp - upAsk) : null;
    const edgeDown = downAsk ? (pDown - downAsk) : null;
    return `
      <div class="cl-card">
        <div class="cl-card-title">Edge vs ask</div>
        <div class="pr-edge-grid">
          <div><div class="cl-k">P(Up)</div><div class="cl-v cl-up">${pct(pUp, 1)}</div></div>
          <div><div class="cl-k">Up ask</div><div class="cl-v">$${fmt(upAsk, 3)}</div></div>
          <div><div class="cl-k">edge Up</div><div class="cl-v ${edgeUp > 0 ? 'cl-up' : 'cl-down'}">${sign(edgeUp, 3)}</div></div>
          <div><div class="cl-k">σ ann</div><div class="cl-v">${s.sigma_annual != null ? (Number(s.sigma_annual)*100).toFixed(2)+'%' : '—'}</div></div>
          <div><div class="cl-k">P(Down)</div><div class="cl-v cl-down">${pct(pDown, 1)}</div></div>
          <div><div class="cl-k">Down ask</div><div class="cl-v">$${fmt(downAsk, 3)}</div></div>
          <div><div class="cl-k">edge Down</div><div class="cl-v ${edgeDown > 0 ? 'cl-up' : 'cl-down'}">${sign(edgeDown, 3)}</div></div>
          <div><div class="cl-k">Режим σ</div><div class="cl-v">${s.vol_regime || '—'}</div></div>
        </div>
      </div>`;
  }

  function renderAccount(s) {
    return `
      <div class="cl-card">
        <div class="cl-card-title">Счёт</div>
        <div class="pr-kpi-grid">
          <div><div class="cl-k">Банк</div><div class="cl-v">$${fmt(s.bank, 2)}</div></div>
          <div><div class="cl-k">P&L сегодня</div><div class="cl-v ${s.pnl_today >= 0 ? 'cl-up' : 'cl-down'}">${sign(s.pnl_today, 2)}</div></div>
          <div><div class="cl-k">P&L total</div><div class="cl-v ${s.pnl_total >= 0 ? 'cl-up' : 'cl-down'}">${sign(s.pnl_total, 2)}</div></div>
          <div><div class="cl-k">Сделок сегодня</div><div class="cl-v">${s.trades_today || 0}</div></div>
        </div>
      </div>`;
  }

  function renderConfig(c, featureNames, exitModes, isOpen) {
    // Inline one-line toggle+weight per feature, 2 per row
    const featCells = featureNames.map(name => {
      const enabled = c[`use_${name}`] !== false;
      const w = Number(c[`w_${name}`] || 0);
      return `
        <div class="pr-cfg-feat">
          <label class="pr-cfg-toggle">
            <input type="checkbox" data-cfg="use_${name}" ${enabled ? 'checked' : ''}/>
            <span>${name}</span>
          </label>
          <input class="cl-input pr-cfg-weight" type="number" step="0.05" min="0" max="2" data-cfg="w_${name}" value="${w.toFixed(2)}" title="вес"/>
        </div>`;
    }).join("");

    const exitOpts = exitModes.map(m => `<option value="${m}" ${c.exit_mode===m?'selected':''}>${m}</option>`).join("");

    // Every numeric input as a tight k/v cell
    const nf = (k, label, step = 0.01) =>
      `<label class="pr-cfg-field"><span>${label}</span><input class="cl-input" type="number" step="${step}" data-cfg="${k}" value="${c[k]}"/></label>`;

    return `
      <details class="cl-card pr-cfg-card" ${isOpen ? 'open' : ''}>
        <summary class="pr-cfg-summary">
          <span class="cl-card-title" style="margin:0">Конфиг</span>
          <span class="pr-cfg-hint">${c.exit_mode} · size $${c.trade_size} · P≥${c.p_entry_min} · edge≥${c.entry_edge_min}</span>
        </summary>

        <div class="pr-cfg-body">
          <div class="pr-cfg-group">
            <div class="pr-cfg-lbl">Фичи модели (toggle · weight)</div>
            <div class="pr-cfg-feat-grid">${featCells}</div>
          </div>

          <div class="pr-cfg-group">
            <div class="pr-cfg-lbl">Ворота входа</div>
            <div class="pr-cfg-fields">
              ${nf('p_entry_min', 'P≥')}
              ${nf('entry_edge_min', 'edge≥')}
              ${nf('max_spread', 'spread≤', 0.005)}
              ${nf('price_min', 'p_min', 0.05)}
              ${nf('price_max', 'p_max', 0.05)}
              ${nf('min_target_delta', 'Δ target≥', 0.0001)}
              ${nf('trade_size', 'size $', 1)}
            </div>
          </div>

          <div class="pr-cfg-group">
            <div class="pr-cfg-lbl">Exit · фазы</div>
            <div class="pr-cfg-fields">
              <label class="pr-cfg-field"><span>mode</span><select class="cl-input" data-cfg="exit_mode">${exitOpts}</select></label>
              ${nf('tp_pct', 'TP')}
              ${nf('sl_pct', 'SL')}
              ${nf('flip_p_threshold', 'flip P<')}
              ${nf('early_exit_p', 'early P<')}
              ${nf('min_hold_seconds', 'hold s', 1)}
              ${nf('phase_observe_end', 'obs→', 1)}
              ${nf('phase_main_end', 'main→', 1)}
              ${nf('phase_revise_end', 'rev→', 1)}
            </div>
          </div>

          <div class="pr-cfg-group">
            <div class="pr-cfg-lbl">Сглаживание P(Up) — EWMA</div>
            <div class="pr-cfg-fields">
              <label class="pr-cfg-toggle" style="padding-top:14px">
                <input type="checkbox" data-cfg="p_ewma_enabled" ${c.p_ewma_enabled !== false ? 'checked' : ''}/>
                <span>enabled</span>
              </label>
              ${nf('p_ewma_lambda', 'λ (0..1)', 0.01)}
            </div>
          </div>

          <div class="pr-cfg-actions">
            <button class="cl-btn cl-btn-primary" data-action="save-config">Сохранить</button>
            <span class="cl-k" id="pr-cfg-msg"></span>
          </div>
        </div>
      </details>`;
  }

  function renderTrades(trades) {
    if (!trades || !trades.length) {
      return `<div class="cl-card">
        <div class="cl-card-title">Лог сделок</div>
        <div class="cl-empty">ещё нет сделок — бот наблюдает за рынком</div>
      </div>`;
    }

    // Aggregate per session (slug × side): one round-trip row per trade.
    // entry kind + (exit|settle) = one row. Lone entry = "open" status.
    const groups = {};  // key: slug|side
    trades.forEach(t => {
      const key = (t.slug || "?") + "|" + (t.side || "?");
      if (!groups[key]) groups[key] = { key, slug: t.slug, side: t.side, entry: null, close: null, mode: t.mode };
      if (t.kind === "entry") groups[key].entry = t;
      else if (t.kind === "exit" || t.kind === "settle") groups[key].close = t;
      if (t.mode) groups[key].mode = t.mode;
    });
    const trips = Object.values(groups).sort((a, b) => {
      const ta = (a.close?.ts) || (a.entry?.ts) || 0;
      const tb = (b.close?.ts) || (b.entry?.ts) || 0;
      return tb - ta;
    });

    const finalized = trips.filter(r => r.close && r.close.pnl != null);
    const wins   = finalized.filter(r => Number(r.close.pnl) > 0).length;
    const losses = finalized.filter(r => Number(r.close.pnl) <= 0).length;
    const totalPnl = finalized.reduce((a, r) => a + Number(r.close.pnl || 0), 0);
    const winRate = finalized.length ? (wins / finalized.length * 100).toFixed(0) + "%" : "—";
    const openCnt = trips.filter(r => r.entry && !r.close).length;

    const statusChip = (r) => {
      if (!r.close) return '<span class="pr-trade-badge" style="background:#2a2b30;color:#a8aab2">OPEN</span>';
      if (r.close.kind === "settle") {
        const reason = (r.close.reason || "").toUpperCase();
        if (reason === "WIN")  return '<span class="pr-trade-badge" style="background:#1e3a26;color:#6b9d6b">WIN</span>';
        if (reason === "LOSS") return '<span class="pr-trade-badge" style="background:#3b2326;color:#c96442">LOSS</span>';
        return `<span class="pr-trade-badge pr-badge-settle">${reason||'SETTLE'}</span>`;
      }
      const pnl = Number(r.close.pnl || 0);
      if (pnl > 0)  return '<span class="pr-trade-badge" style="background:#1e3a26;color:#6b9d6b">CLOSED</span>';
      if (pnl < 0)  return '<span class="pr-trade-badge" style="background:#3b2326;color:#c96442">CLOSED</span>';
      return '<span class="pr-trade-badge pr-badge-exit">CLOSED</span>';
    };

    const fmtTime = ts => {
      const d = new Date((ts || 0) * 1000);
      return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}`;
    };

    const rows = trips.slice(0, 80).map(r => {
      const e = r.entry, x = r.close;
      const tTime = e ? fmtTime(e.ts) : (x ? fmtTime(x.ts) : "—");
      const side = (r.side || "").toUpperCase();
      const sideCls = r.side === "up" ? "cl-up" : "cl-down";
      const qty = Number((e && e.qty) || (x && x.qty) || 0).toFixed(1);
      const entryPx = e && e.price != null ? "$" + Number(e.price).toFixed(3)
                   : (x && x.entry_price != null ? "$" + Number(x.entry_price).toFixed(3) : "—");
      const exitPx = x && x.exit_price != null ? "$" + Number(x.exit_price).toFixed(3) : "—";

      let pnlCell = '<td class="dim">·</td>';
      if (x && x.pnl != null) {
        const pnl = Number(x.pnl);
        const pct = x.pnl_pct != null ? Number(x.pnl_pct) * 100 : null;
        const cls = pnl > 0 ? "cl-up" : (pnl < 0 ? "cl-down" : "");
        const sign = pnl > 0 ? "+" : "";
        const pctStr = pct != null ? ` <span class="dim" style="font-size:10px">(${sign}${pct.toFixed(1)}%)</span>` : "";
        pnlCell = `<td class="cl-mono ${cls}" style="white-space:nowrap">${statusChip(r)} ${sign}$${pnl.toFixed(2)}${pctStr}</td>`;
      } else {
        pnlCell = `<td>${statusChip(r)}</td>`;
      }

      const reason = x && x.reason ? x.reason
                   : (e && e.p_side != null ? `P=${Number(e.p_side).toFixed(2)}` : "");
      const mode = (r.mode === "paper")
        ? '<span class="pr-mode-paper">paper</span>'
        : '<span class="pr-mode-live">live</span>';
      const shortSlug = (r.slug || "").replace(/^btc-updown-5m-/, "");

      return `
        <tr>
          <td class="cl-mono">${tTime}</td>
          <td class="${sideCls}"><b>${side}</b></td>
          <td class="cl-mono">${qty}</td>
          <td class="cl-mono">${entryPx}</td>
          <td class="cl-mono">${exitPx}</td>
          ${pnlCell}
          <td class="cl-k">${reason}</td>
          <td>${mode}</td>
          <td class="cl-mono dim" style="font-size:10px">${shortSlug}</td>
        </tr>`;
    }).join("");

    const totalColor = totalPnl > 0 ? "#6b9d6b" : (totalPnl < 0 ? "#c96442" : "#a8aab2");
    const summaryBar = finalized.length ? `
      <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:12px;font-family:var(--mono,monospace);margin:4px 0 12px 0;padding:8px 12px;background:#1a1b1f;border-radius:6px">
        <span class="dim">Закрытых:</span> <b>${finalized.length}</b>
        <span class="dim">W/L:</span> <b style="color:#6b9d6b">${wins}</b>/<b style="color:#c96442">${losses}</b>
        <span class="dim">Win-rate:</span> <b>${winRate}</b>
        <span class="dim">Σ PnL:</span> <b style="color:${totalColor}">${totalPnl>=0?'+':''}$${totalPnl.toFixed(2)}</b>
        ${openCnt ? `<span class="dim">· открытых:</span> <b>${openCnt}</b>` : ''}
      </div>` : '';

    return `
      <div class="cl-card">
        <div class="pr-trades-head">
          <div class="cl-card-title" style="margin:0">Лог сделок <span class="dim" style="font-weight:400;font-size:12px">· ${trips.length} round-trip${trips.length===1?'':'s'}</span></div>
        </div>
        ${summaryBar}
        <div class="pr-trades-wrap">
          <table class="pr-table pr-trades-table">
            <thead>
              <tr>
                <th>Время</th><th>Side</th><th>Qty</th>
                <th>Вход</th><th>Выход</th><th>PnL</th>
                <th>Причина</th><th>Mode</th><th>Сессия</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>`;
  }

  function renderCalibration(report) {
    if (!report || !report.ok) {
      const why = report && report.reason ? report.reason : "нет данных";
      return `<div class="cl-card"><div class="cl-card-title">Калибровка (автобектестинг)</div>
        <div class="cl-empty">${why} — появится после первых завершённых сессий</div></div>`;
    }
    const bins = report.reliability || [];
    const binsHtml = bins.map(b => {
      const pred = b.avg_pred;
      const emp = b.emp_freq;
      const barH = b.n > 0 ? Math.min(100, Math.max(3, Math.log10(1 + b.n) * 35)) : 2;
      const delta = (pred != null && emp != null) ? Math.abs(pred - emp) : null;
      const colorBad = delta != null && delta > 0.1;
      return `
        <div class="pr-bin" title="bin ${b.lo}–${b.hi}\nn=${b.n}\npred=${fmt(pred,3)}\nemp=${fmt(emp,3)}">
          <div class="pr-bin-bar" style="height:${barH}%;background:${colorBad?'#c96442':'#6b9d6b'}"></div>
          <div class="pr-bin-lbl">${b.lo}</div>
        </div>`;
    }).join("");

    const tuning = report.tuning || {};
    const weightsRec = tuning.recommended_weights ?
      Object.entries(tuning.recommended_weights).map(([k, v]) =>
        `<span class="cl-chip">${k}: ${v}</span>`).join("") : "";
    const improveClass = tuning.improvement_pct > 0 ? "cl-up" : "cl-down";

    const sessionRows = (report.per_session || []).slice(0, 12).map(s => `
      <tr>
        <td class="cl-mono">${s.slug}</td>
        <td class="cl-${s.outcome==='up'?'up':'down'}">${s.outcome}</td>
        <td>${s.n_preds}</td>
        <td>${fmt(s.brier, 3)}</td>
        <td>${fmt(s.brier_last_60s, 3)}</td>
        <td>${fmt(s.final_p_up, 3)}</td>
      </tr>`).join("");

    return `
      <div class="cl-card">
        <div class="cl-card-title">Калибровка (автобектестинг)</div>
        <div class="cl-grid-4">
          <div><div class="cl-k">Сессий</div><div class="cl-v">${report.n_sessions}</div></div>
          <div><div class="cl-k">Brier текущий</div><div class="cl-v">${fmt(report.brier_aggregate, 4)}</div></div>
          <div><div class="cl-k">Цель</div><div class="cl-v">≤ ${report.brier_target}</div></div>
          <div><div class="cl-k">Оценка</div><div class="cl-v ${report.brier_aggregate <= report.brier_target ? 'cl-up' : 'cl-down'}">
            ${report.brier_aggregate <= report.brier_target ? 'в цели' : 'выше цели'}</div></div>
        </div>

        <div class="pr-reliability">${binsHtml}</div>
        <div class="cl-k" style="text-align:center;margin-top:4px">reliability: предсказанная частота по 10 бинам (чем ровнее — тем лучше калибровка)</div>

        <div class="pr-tuning">
          <div class="cl-card-title" style="margin-top:10px">Рекомендации тюнинга</div>
          ${tuning.ok ? `
            <div>Baseline Brier: <b>${tuning.baseline_brier}</b> → tuned: <b>${tuning.tuned_brier}</b>
              <span class="${improveClass}">(${sign(tuning.improvement_pct, 2)}%)</span></div>
            <div style="margin-top:6px">Рекомендованные веса: ${weightsRec}</div>
            <button class="cl-btn" style="margin-top:8px" data-action="apply-weights"
              data-weights='${JSON.stringify(tuning.recommended_weights)}'>Применить</button>
          ` : `<div class="cl-empty">${tuning.reason || 'недостаточно данных'}</div>`}
        </div>

        <div class="pr-table-wrap">
          <table class="pr-table">
            <thead><tr><th>Сессия</th><th>Исход</th><th>n</th><th>Brier</th><th>Brier&nbsp;60s</th><th>final&nbsp;P</th></tr></thead>
            <tbody>${sessionRows}</tbody>
          </table>
        </div>
      </div>`;
  }

  // ------------------------------------------------------------------- main

  function bindHandlers(root) {
    root.querySelectorAll("[data-action]").forEach(btn => {
      btn.addEventListener("click", async (ev) => {
        const a = btn.getAttribute("data-action");
        try {
          if (a === "toggle") await jpost("/api/prophet/btc/m5/toggle");
          else if (a === "paper") await jpost("/api/prophet/btc/m5/paper");
          else if (a === "live") {
            if (!confirm("Перевести Пророка в LIVE? Ставки пойдут реальными USDC.")) return;
            await jpost("/api/prophet/btc/m5/live");
          }
          else if (a === "calibrate") { await refreshCalibration(); return; }
          else if (a === "reset-counters") {
            if (!confirm("Сбросить все счётчики Пророка (сделки, PnL, журнал)? Это не отменяет открытые позиции.")) return;
            await jpost("/api/prophet/btc/m5/reset_counters");
          }
          else if (a === "apply-weights") {
            const w = JSON.parse(btn.getAttribute("data-weights") || "{}");
            const payload = {};
            for (const k in w) payload[`w_${k}`] = w[k];
            await jpost("/api/prophet/btc/m5/config", payload);
          }
          else if (a === "save-config") { await saveConfig(); return; }
          await refresh();
        } catch (e) {
          console.error(e);
        }
      });
    });
  }

  async function saveConfig() {
    const inputs = panelEl.querySelectorAll("[data-cfg]");
    const payload = {};
    inputs.forEach(el => {
      const k = el.getAttribute("data-cfg");
      if (el.type === "checkbox") payload[k] = el.checked;
      else if (el.type === "number") payload[k] = Number(el.value);
      else payload[k] = el.value;
    });
    const r = await jpost("/api/prophet/btc/m5/config", payload);
    const msg = panelEl.querySelector("#pr-cfg-msg");
    if (msg) msg.textContent = r && r.ok ? "✓ сохранено" : "ошибка";
    setTimeout(() => { if (msg) msg.textContent = ""; }, 2000);
  }

  async function refreshCalibration() {
    try {
      const r = await jget(CAL_URL);
      const el = panelEl.querySelector("#pr-calibration");
      if (el) el.innerHTML = renderCalibration(r);
      bindHandlers(panelEl);
    } catch (e) {
      console.error("calibration refresh", e);
    }
  }

  async function refresh() {
    if (!panelEl || !panelEl.classList.contains("active")) return;
    try {
      const [statusResp] = await Promise.all([jget(STATE_URL)]);
      const s = statusResp.state || {};
      const c = statusResp.config || {};
      const featureNames = statusResp.feature_names || [];
      const exitModes = statusResp.exit_modes || ["hold","tp_sl","flip","hybrid"];
      const p = s.last_prediction || null;

      // Config form is only re-rendered if config actually changed (to not eat
      // the user's in-progress input).
      const cfgHash = JSON.stringify(c);
      const cfgChanged = cfgHash !== lastConfigSnapshot;
      lastConfigSnapshot = cfgHash;

      const heroEl = panelEl.querySelector("#pr-hero");
      const edgeEl = panelEl.querySelector("#pr-edge");
      const contribEl = panelEl.querySelector("#pr-contrib");
      const posEl = panelEl.querySelector("#pr-position");
      const acctEl = panelEl.querySelector("#pr-account");
      const cfgEl = panelEl.querySelector("#pr-config");

      if (heroEl) heroEl.innerHTML = renderHero(s, c);
      if (edgeEl) edgeEl.innerHTML = renderEdge(s, p);
      if (contribEl) contribEl.innerHTML = renderContributions(p);
      if (posEl) posEl.innerHTML = renderPosition(s);
      if (acctEl) acctEl.innerHTML = renderAccount(s);
      if (cfgEl && cfgChanged) {
        // Preserve open/closed state of the <details> across re-renders
        const prev = cfgEl.querySelector("details.pr-cfg-card");
        const wasOpen = prev ? prev.hasAttribute("open") : true;
        cfgEl.innerHTML = renderConfig(c, featureNames, exitModes, wasOpen);
      }

      bindHandlers(panelEl);
    } catch (e) {
      console.error("prophet refresh", e);
    }
  }

  function scaffold(el) {
    el.innerHTML = `
      <div class="cl-wrap">
        <div id="pr-hero"></div>
        <div class="pr-flow">
          <div class="pr-col">
            <div id="pr-edge"></div>
            <div id="pr-contrib"></div>
          </div>
          <div class="pr-col">
            <div id="pr-position"></div>
          </div>
        </div>
        <div id="pr-trades"></div>
        <div class="pr-bottom-2col">
          <div id="pr-calibration"></div>
          <div id="pr-config"></div>
        </div>
      </div>`;
  }

  async function refreshTrades() {
    if (!panelEl || !panelEl.classList.contains("active")) return;
    try {
      const r = await jget(TRADES_URL);
      const el = panelEl.querySelector("#pr-trades");
      if (el) el.innerHTML = renderTrades(r.trades || []);
    } catch (e) {
      console.error("trades refresh", e);
    }
  }

  let tradesTimer = null;

  window.loadProphetBtcM5 = async function (el) {
    panelEl = el;
    scaffold(el);
    await refresh();
    await refreshTrades();
    await refreshCalibration();
    if (timer) clearInterval(timer);
    timer = setInterval(refresh, 1000);  // 1 Hz matches bot cadence
    if (tradesTimer) clearInterval(tradesTimer);
    tradesTimer = setInterval(refreshTrades, 3000);
    if (calibrationTimer) clearInterval(calibrationTimer);
    calibrationTimer = setInterval(refreshCalibration, 60_000);
  };

  window.unloadProphetBtcM5 = function () {
    if (timer) { clearInterval(timer); timer = null; }
    if (tradesTimer) { clearInterval(tradesTimer); tradesTimer = null; }
    if (calibrationTimer) { clearInterval(calibrationTimer); calibrationTimer = null; }
    panelEl = null;
  };
})();
