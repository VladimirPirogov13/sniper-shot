/* Sniper M5 — late-window BTC sniper panel.
 * Exposes window.loadSniperBtcM5 / window.unloadSniperBtcM5.
 * Re-uses Prophet's .cl-* and .pr-* tokens; adds no new CSS classes.
 */
(function () {
  "use strict";

  const STATE_URL  = "/api/sniper/btc/m5/state";
  const TRADES_URL = "/api/sniper/btc/m5/trades?limit=80";

  let panelEl = null;
  let timer = null;
  let tradesTimer = null;
  let lastCfgSnap = null;

  function fmt(v, d = 2, dash = "—") {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return dash;
    return Number(v).toFixed(d);
  }
  function pct(v, d = 1) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
    return (Number(v) * 100).toFixed(d) + "%";
  }
  function sign(v, d = 2) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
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

  // ---------------------------------------------------- renderers

  function renderHero(s, c) {
    const snap = s.last_snapshot || {};
    const phase = s.session_phase || "—";
    const phaseColor =
      phase === "snipe_window" ? "var(--accent)" :
      phase === "frozen" ? "#6f7380" :
      phase === "watch" ? "#7d8a8f" :
      phase === "off" ? "#4b4e57" : "#4b4e57";
    const tLeft = snap.time_left;
    const tLeftStr = (tLeft != null) ? Math.round(tLeft) + "s" : "—";
    const inWin = (tLeft != null) &&
                  tLeft >= (c.entry_window_end || 10) &&
                  tLeft <= (c.entry_window_start || 35);
    const paper = (c.paper_mode !== false);
    const z = snap.z;
    const pUp = snap.p_up;
    const pUpDisp = pUp != null ? (pUp * 100).toFixed(1) + "%" : "—";
    const pBar = pUp != null ? (pUp * 100).toFixed(0) : 50;

    return `
      <div class="cl-card pr-hero">
        <div class="pr-hero-row">
          <div>
            <div class="cl-k">Снайпер · BTC · M5 · late-window [${c.entry_window_end || 10}..${c.entry_window_start || 35}]s</div>
            <h2 class="pr-title">P(Up) <span class="pr-p">${pUpDisp}</span></h2>
            <div class="cl-k" style="margin-top:2px">
              z=${z != null ? sign(z, 2) : "—"} · σ·√τ=${snap.sigma_tau != null ? fmt(snap.sigma_tau, 5) : "—"} · σ ann=${snap.sigma_ann != null ? (snap.sigma_ann*100).toFixed(1)+"%" : "—"}
            </div>
          </div>
          <div class="pr-hero-chips">
            <span class="cl-chip" style="background:${phaseColor};color:#1a1b1f">${phase}</span>
            <span class="cl-chip ${inWin ? 'cl-chip-live' : ''}">T−${tLeftStr}${inWin ? ' ● IN WINDOW' : ''}</span>
            <span class="cl-chip ${paper ? 'cl-chip-paper' : 'cl-chip-live'}">${paper ? 'PAPER' : 'LIVE'}</span>
            <span class="cl-chip">${c.enabled ? 'ON' : 'OFF'}</span>
          </div>
        </div>
        <div class="pr-bar">
          <div class="pr-bar-up" style="width:${pBar}%"></div>
          <div class="pr-bar-mark" style="left:50%"></div>
        </div>
        <div class="pr-bar-legend"><span>Down</span><span>50/50</span><span>Up</span></div>
        <div class="pr-actions">
          <button class="cl-btn" data-action="toggle">${c.enabled ? 'Остановить' : 'Запустить'}</button>
          <button class="cl-btn ${paper ? 'cl-btn-primary' : ''}" data-action="paper">Paper</button>
          <button class="cl-btn ${!paper ? 'cl-btn-danger' : ''}" data-action="live">Go LIVE</button>
          <button class="cl-btn cl-btn-danger" data-action="reset">Сбросить счётчики</button>
        </div>
      </div>`;
  }

  function renderEdge(s) {
    const snap = s.last_snapshot || {};
    const pUp = snap.p_up;
    const pDown = snap.p_down;
    const upAsk = snap.up_ask;
    const downAsk = snap.down_ask;
    const edgeUp = (pUp != null && upAsk != null) ? pUp - upAsk : null;
    const edgeDown = (pDown != null && downAsk != null) ? pDown - downAsk : null;
    return `
      <div class="cl-card">
        <div class="cl-card-title">Edge vs ask</div>
        <div class="pr-edge-grid">
          <div><div class="cl-k">P(Up)</div><div class="cl-v cl-up">${pct(pUp)}</div></div>
          <div><div class="cl-k">Up ask</div><div class="cl-v">$${fmt(upAsk, 3)}</div></div>
          <div><div class="cl-k">edge Up</div><div class="cl-v ${edgeUp > 0 ? 'cl-up' : 'cl-down'}">${sign(edgeUp, 3)}</div></div>
          <div><div class="cl-k">Режим σ</div><div class="cl-v">${s.vol_regime || '—'}</div></div>
          <div><div class="cl-k">P(Down)</div><div class="cl-v cl-down">${pct(pDown)}</div></div>
          <div><div class="cl-k">Down ask</div><div class="cl-v">$${fmt(downAsk, 3)}</div></div>
          <div><div class="cl-k">edge Down</div><div class="cl-v ${edgeDown > 0 ? 'cl-up' : 'cl-down'}">${sign(edgeDown, 3)}</div></div>
          <div><div class="cl-k">BTC</div><div class="cl-v">${snap.btc_now != null ? '$'+Number(snap.btc_now).toLocaleString('en-US',{maximumFractionDigits:1}) : '—'}</div></div>
        </div>
      </div>`;
  }

  function renderPosition(s) {
    if (!s.position_side) {
      if (s.pending_order_id) {
        return `<div class="cl-card">
          <div class="cl-card-title">Позиция</div>
          <div class="cl-empty">pending: ${s.pending_side || '?'} ×${fmt(s.pending_qty, 0)}</div>
        </div>`;
      }
      return `<div class="cl-card pr-pos-empty">
        <div class="cl-card-title">Позиция</div>
        <div class="cl-empty">нет открытой позиции</div>
      </div>`;
    }
    const side = s.position_side;
    const qty = Number(s.position_qty || 0);
    const eff = Number(s.position_avg_price || 0);
    const raw = Number(s.position_raw_fill_price || eff);
    const invested = qty * eff;
    return `
      <div class="cl-card">
        <div class="cl-card-title">Позиция (HOLD до резолва)</div>
        <div class="pr-kpi-grid">
          <div><div class="cl-k">Сторона</div><div class="cl-v cl-${side==='up'?'up':'down'}">${side.toUpperCase()}</div></div>
          <div><div class="cl-k">Кол-во</div><div class="cl-v">${fmt(qty, 0)}</div></div>
          <div><div class="cl-k">Raw fill</div><div class="cl-v">$${fmt(raw, 3)}</div></div>
          <div><div class="cl-k">Effective px</div><div class="cl-v">$${fmt(eff, 3)}</div></div>
          <div><div class="cl-k">Вложено</div><div class="cl-v">$${fmt(invested, 2)}</div></div>
          <div><div class="cl-k">Max payout</div><div class="cl-v cl-up">$${fmt(qty, 2)}</div></div>
        </div>
      </div>`;
  }

  function renderStats(s) {
    const wl = (s.wins_today || 0) + " / " + (s.losses_today || 0);
    const wr = (s.trades_today ? (s.wins_today/s.trades_today*100).toFixed(0)+'%' : '—');
    return `
      <div class="cl-card">
        <div class="cl-card-title">Статистика</div>
        <div class="pr-kpi-grid">
          <div><div class="cl-k">Банк</div><div class="cl-v">$${fmt(s.bank, 2)}</div></div>
          <div><div class="cl-k">P&L total</div><div class="cl-v ${s.pnl_total >= 0 ? 'cl-up':'cl-down'}">${sign(s.pnl_total, 2)}</div></div>
          <div><div class="cl-k">P&L сегодня</div><div class="cl-v ${s.pnl_today >= 0 ? 'cl-up':'cl-down'}">${sign(s.pnl_today, 2)}</div></div>
          <div><div class="cl-k">W / L</div><div class="cl-v">${wl}</div></div>
          <div><div class="cl-k">Win-rate</div><div class="cl-v">${wr}</div></div>
          <div><div class="cl-k">Сделок</div><div class="cl-v">${s.trades_today || 0}</div></div>
        </div>
      </div>`;
  }

  function renderConfig(c, isOpen) {
    const nf = (k, label, step = 0.01) =>
      `<label class="pr-cfg-field"><span>${label}</span><input class="cl-input" type="number" step="${step}" data-cfg="${k}" value="${c[k]}"/></label>`;
    return `
      <details class="cl-card pr-cfg-card" ${isOpen ? 'open' : ''}>
        <summary class="pr-cfg-summary">
          <span class="cl-card-title" style="margin:0">Конфиг</span>
          <span class="pr-cfg-hint">τ [${c.entry_window_end}..${c.entry_window_start}]s · size ${c.trade_size} · |z|≥${c.min_abs_z} · edge≥${c.min_edge}</span>
        </summary>
        <div class="pr-cfg-body">
          <div class="pr-cfg-group">
            <div class="pr-cfg-lbl">Окно входа (секунды до резолва)</div>
            <div class="pr-cfg-fields">
              ${nf('entry_window_start', 'τ верх', 1)}
              ${nf('entry_window_end', 'τ низ', 1)}
              ${nf('max_trades_per_session', 'n/сессия', 1)}
              ${nf('trade_size', 'size sh', 1)}
            </div>
          </div>
          <div class="pr-cfg-group">
            <div class="pr-cfg-lbl">Ворота входа</div>
            <div class="pr-cfg-fields">
              ${nf('min_abs_z', '|z|≥')}
              ${nf('min_p', 'P≥')}
              ${nf('min_edge', 'edge≥')}
              ${nf('max_spread', 'spread≤', 0.005)}
              ${nf('price_min', 'p_min', 0.05)}
              ${nf('price_max', 'p_max', 0.05)}
            </div>
          </div>
          <div class="pr-cfg-group">
            <div class="pr-cfg-lbl">EWMA волатильности</div>
            <div class="pr-cfg-fields">
              ${nf('vol_ewma_lambda', 'λ')}
              ${nf('vol_ewma_min_samples', 'min smp', 1)}
              ${nf('min_sigma_ann', 'σ min')}
              ${nf('max_sigma_ann', 'σ max', 0.1)}
            </div>
          </div>
          <div class="pr-cfg-group">
            <div class="pr-cfg-lbl">Paper slippage — «честная» симуляция исполнения</div>
            <div class="pr-cfg-fields">
              ${nf('paper_fee_pct', 'fee/leg')}
              ${nf('paper_slip_bps_per_share', 'bps/share', 0.5)}
              ${nf('paper_latency_jitter_bps', 'lat jitter bps', 0.5)}
              ${nf('paper_adverse_event_prob', 'adv prob')}
              ${nf('paper_adverse_event_bps_min', 'adv min bps', 5)}
              ${nf('paper_adverse_event_bps_max', 'adv max bps', 5)}
            </div>
          </div>
          <div class="pr-cfg-actions">
            <button class="cl-btn cl-btn-primary" data-action="save">Сохранить</button>
            <span class="cl-k" id="sn-cfg-msg"></span>
          </div>
        </div>
      </details>`;
  }

  function statusChip(kind, reason) {
    if (kind === "settle") {
      if (reason === "WIN") return `<span class="pr-trade-badge" style="background:#2f3b2f;color:#6b9d6b">WIN</span>`;
      if (reason === "LOSS") return `<span class="pr-trade-badge" style="background:#3b2f26;color:#c96442">LOSS</span>`;
      return `<span class="pr-trade-badge pr-badge-settle">${reason||'?'}</span>`;
    }
    if (kind === "entry")  return `<span class="pr-trade-badge pr-badge-entry">ENTRY</span>`;
    if (kind === "submit") return `<span class="pr-trade-badge pr-badge-entry">SUBMIT</span>`;
    return `<span class="pr-trade-badge pr-badge-settle">${kind||'?'}</span>`;
  }

  function renderTrades(trades) {
    if (!trades || !trades.length) {
      return `<div class="cl-card">
        <div class="cl-card-title">Лог сделок</div>
        <div class="cl-empty">ещё нет сделок — снайпер в засаде</div>
      </div>`;
    }
    const rows = trades.map(t => {
      const ts = t.ts ? new Date(t.ts * 1000).toLocaleTimeString('ru-RU') : '—';
      const mode = (t.mode === "paper")
        ? '<span class="pr-mode-paper">paper</span>'
        : '<span class="pr-mode-live">live</span>';
      const side = (t.side || '').toUpperCase();
      const sideCls = t.side === 'up' ? 'cl-up' : (t.side === 'down' ? 'cl-down' : '');
      let pnlCell = '—';
      if (t.kind === 'settle' && t.pnl != null) {
        const cls = t.pnl >= 0 ? 'cl-up' : 'cl-down';
        pnlCell = `<span class="${cls}">${sign(t.pnl,2)}</span>`;
      }
      const px = t.effective_price != null ? '$'+fmt(t.effective_price,3)
               : (t.price != null ? '$'+fmt(t.price,3)
               : (t.ask != null ? '$'+fmt(t.ask,3) : '—'));
      const slip = (t.slip_bps != null) ? fmt(t.slip_bps,0)+' bps' : '—';
      const fee  = (t.fee != null) ? '$'+fmt(t.fee,3) : '—';
      const note = t.reason || t.settle_reason || (t.z != null ? `z=${sign(t.z,2)}` : '');
      return `<tr>
        <td>${ts}</td>
        <td>${statusChip(t.kind, t.reason)}</td>
        <td class="${sideCls}">${side}</td>
        <td>${fmt(t.qty,0)}</td>
        <td>${px}</td>
        <td>${slip}</td>
        <td>${fee}</td>
        <td>${pnlCell}</td>
        <td class="cl-mono">${note}</td>
        <td>${mode}</td>
      </tr>`;
    }).join("");
    return `
      <div class="cl-card">
        <div class="cl-card-title">Лог сделок</div>
        <div class="pr-trades-wrap">
          <table class="pr-table pr-trades-table">
            <thead><tr>
              <th>Время</th><th>Ивент</th><th>Side</th><th>Qty</th><th>Цена (eff)</th>
              <th>Slip</th><th>Fee</th><th>PnL</th><th>Note</th><th>Mode</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>`;
  }

  // ---------------------------------------------------- wiring

  function scaffold(el) {
    el.innerHTML = `
      <div class="cl-wrap">
        <div id="sn-hero"></div>
        <div class="pr-flow">
          <div class="pr-col">
            <div id="sn-edge"></div>
            <div id="sn-stats"></div>
          </div>
          <div class="pr-col">
            <div id="sn-position"></div>
          </div>
        </div>
        <div id="sn-trades"></div>
        <div id="sn-config"></div>
      </div>`;
  }

  async function refresh() {
    if (!panelEl || !panelEl.classList.contains("active")) return;
    try {
      const r = await jget(STATE_URL);
      const s = r.state || {};
      const c = r.config || {};
      const cfgChanged = !lastCfgSnap || JSON.stringify(c) !== lastCfgSnap;
      lastCfgSnap = JSON.stringify(c);
      panelEl.querySelector("#sn-hero").innerHTML = renderHero(s, c);
      panelEl.querySelector("#sn-edge").innerHTML = renderEdge(s);
      panelEl.querySelector("#sn-position").innerHTML = renderPosition(s);
      panelEl.querySelector("#sn-stats").innerHTML = renderStats(s);
      const cfgEl = panelEl.querySelector("#sn-config");
      if (cfgEl && cfgChanged) {
        const prev = cfgEl.querySelector("details.pr-cfg-card");
        const wasOpen = prev ? prev.hasAttribute("open") : false;
        cfgEl.innerHTML = renderConfig(c, wasOpen);
      }
      bindHandlers();
    } catch (e) {
      console.error("sniper refresh", e);
    }
  }

  async function refreshTrades() {
    if (!panelEl || !panelEl.classList.contains("active")) return;
    try {
      const r = await jget(TRADES_URL);
      const el = panelEl.querySelector("#sn-trades");
      if (el) el.innerHTML = renderTrades(r.trades || []);
    } catch (e) {
      console.error("sniper trades", e);
    }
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
    const r = await jpost("/api/sniper/btc/m5/config", payload);
    const msg = panelEl.querySelector("#sn-cfg-msg");
    if (msg) msg.textContent = r && r.ok ? "✓ сохранено" : "ошибка";
    setTimeout(() => { if (msg) msg.textContent = ""; }, 2000);
  }

  function bindHandlers() {
    panelEl.querySelectorAll("[data-action]").forEach(btn => {
      if (btn.dataset._bound) return;
      btn.dataset._bound = "1";
      btn.addEventListener("click", async () => {
        const a = btn.getAttribute("data-action");
        try {
          if (a === "toggle") await jpost("/api/sniper/btc/m5/toggle");
          else if (a === "paper") await jpost("/api/sniper/btc/m5/paper");
          else if (a === "live") {
            if (!confirm("Перевести Снайпера в LIVE? Ставки пойдут реальными USDC.")) return;
            await jpost("/api/sniper/btc/m5/live");
          }
          else if (a === "reset") {
            if (!confirm("Сбросить счётчики Снайпера (PnL, журнал)?")) return;
            await jpost("/api/sniper/btc/m5/reset_counters");
          }
          else if (a === "save") { await saveConfig(); return; }
          await refresh();
        } catch (e) { console.error(e); }
      });
    });
  }

  window.loadSniperBtcM5 = async function (el) {
    panelEl = el;
    scaffold(el);
    await refresh();
    await refreshTrades();
    if (timer) clearInterval(timer);
    timer = setInterval(refresh, 1000);
    if (tradesTimer) clearInterval(tradesTimer);
    tradesTimer = setInterval(refreshTrades, 3000);
  };

  window.unloadSniperBtcM5 = function () {
    if (timer) { clearInterval(timer); timer = null; }
    if (tradesTimer) { clearInterval(tradesTimer); tradesTimer = null; }
    panelEl = null;
    lastCfgSnap = null;
  };
})();
