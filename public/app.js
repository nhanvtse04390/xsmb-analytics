const state = {
  windowSize: 100,
  serverless: false,
  sseConnected: false,
  autoSyncTriggeredAtZero: false,
  dashboard: null,
  scheduler: null,
  currentDrawDate: null,
  recentDates: [],
  secondsUntilNext: 0
};

function showToast(message, isError = false) {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${isError ? 'error' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4500);
}

function formatCountdown(sec) {
  if (sec < 0) sec = 0;
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function updateLiveClockAndCountdown() {
  const now = new Date();
  const vnTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(now);
  document.getElementById('vnClockText').textContent = `${vnTime} (GMT+7)`;

  if (state.scheduler) {
    const cfg = state.scheduler.config;
    const hh = String(cfg.syncHour).padStart(2, '0');
    const mm = String(cfg.syncMinute).padStart(2, '0');
    if (!cfg.autoSyncEnabled) {
      document.getElementById('scheduleStatusText').textContent = `Tự động (${hh}:${mm}): Đang tắt`;
    } else {
      if (state.secondsUntilNext > 0) {
        state.secondsUntilNext = Math.max(0, state.secondsUntilNext - 1);
        if (state.secondsUntilNext === 0 && !state.autoSyncTriggeredAtZero) {
          state.autoSyncTriggeredAtZero = true;
          fetch('/api/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
          })
            .then(() => fetchDashboard())
            .finally(() => {
              setTimeout(() => {
                state.autoSyncTriggeredAtZero = false;
              }, 65000);
            });
        }
      }
      document.getElementById('scheduleStatusText').textContent =
        `Tự động ${hh}:${mm} • Còn ${formatCountdown(state.secondsUntilNext)}`;
    }
  }
}

async function fetchDashboard() {
  try {
    const res = await fetch(`/api/dashboard?window=${state.windowSize}`);
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Lỗi tải dữ liệu');

    state.serverless = Boolean(json.serverless);
    state.scheduler = json.scheduler;
    state.secondsUntilNext = json.scheduler.secondsUntilNext || 0;
    state.dashboard = json.data;

    if (!state.serverless && !state.sseConnected) {
      connectLocalSSE();
    }

    if (json.data.empty) {
      showToast('Đang đồng bộ dữ liệu lần đầu, vui lòng chờ giây lát...');
      return;
    }

    state.recentDates = json.data.recentDates || [];
    state.currentDrawDate = json.data.latestDraw.date;

    renderAll(json.data, json.logs || []);
  } catch (err) {
    showToast(`Không thể tải dữ liệu: ${err.message}`, true);
  }
}

function renderAll(data, logs) {
  renderKPIs(data);
  renderPredictionHero(data.prediction);
  populateDateDropdown(data.recentDates, data.latestDraw.date);
  renderPrizeBoard(data.latestDraw);
  renderHeatmapAndFreq(data.statistics);
  renderLoGanTable(data.statistics.loGanList);
  renderDistributions(data.statistics.distributions);
  renderCoOccurringPairs(data.statistics.coOccurringPairs);
  renderBacktestAndLogs(data.backtest, logs);
}

function renderKPIs(data) {
  document.getElementById('kpiLatestDate').textContent = data.meta.latestDateFormatted;
  document.getElementById('kpiTotalDraws').textContent =
    `${data.meta.totalDraws} kỳ lưu trữ (từ ${data.meta.earliestDate})`;
  document.getElementById('kpiLatestSpecial').textContent = data.latestDraw.special;
  document.getElementById('kpiLatestDe').textContent =
    `Đề về: ${data.latestDraw.de} (Tổng ${(Number(data.latestDraw.de[0]) + Number(data.latestDraw.de[1])) % 10})`;
  document.getElementById('kpiNextDate').textContent = data.prediction.nextDateFormatted;

  if (data.backtest) {
    document.getElementById('kpiBacktestRate').textContent = `${data.backtest.winDayRatePct}% kỳ trúng`;
    document.getElementById('kpiBacktestAvg').textContent =
      `TB ${data.backtest.avgFlashesPerDay} nháy / kỳ (${data.backtest.daysWithAtLeastOneHit}/${data.backtest.testDays} kỳ nổ)`;
  }
}

function renderPredictionHero(pred) {
  document.getElementById('predTargetDate').textContent = pred.nextDateFormatted;
  document.getElementById('predBasedOnDate').textContent = pred.basedOnDateFormatted;

  // Top 3 Spotlight
  const top3El = document.getElementById('top3Grid');
  top3El.innerHTML = pred.top3Spotlight
    .map((item, idx) => {
      const rankLabels = ['TOP 1 • BẠCH THỦ XÁC SUẤT', 'TOP 2 • ỨNG VIÊN SÁNG GIÁ', 'TOP 3 • ĐIỂM RƠI CHU KỲ'];
      const b = item.breakdown;
      return `
        <div class="spot-card ${idx === 0 ? 'rank-1' : ''}" data-num="${item.number}">
          <div class="spot-top">
            <div class="spot-ball">${item.number}</div>
            <div class="spot-metrics">
              <span class="spot-rank-tag">${rankLabels[idx]}</span>
              <div class="spot-prob">${item.probabilityPct}%</div>
              <div class="spot-prob-label">Điểm tổng hợp: ${item.compositeScore}/100</div>
            </div>
          </div>
          <div class="factor-bars">
            ${renderFactorBar('Markov', b.markov)}
            ${renderFactorBar('Tần suất', b.frequency)}
            ${renderFactorBar('Chu kỳ', b.cycle)}
            ${renderFactorBar('Theo Thứ', b.dayOfWeek)}
          </div>
          <ul class="spot-reasons">
            ${item.reasons.slice(0, 3).map((r) => `<li>${r}</li>`).join('')}
          </ul>
        </div>
      `;
    })
    .join('');

  // Top 12 Loto
  const top12El = document.getElementById('top12Grid');
  top12El.innerHTML = pred.top12Loto
    .map(
      (item) => `
      <div class="loto-chip" data-num="${item.number}" title="Nhấn để xem phân tích số ${item.number}">
        <div class="chip-rank">#${item.rank}</div>
        <div class="chip-num">${item.number}</div>
        <div class="chip-prob">${item.probabilityPct}%</div>
      </div>
    `
    )
    .join('');

  // Top Symmetric Pairs
  const pairsEl = document.getElementById('symmetricPairsList');
  pairsEl.innerHTML = pred.topSymmetricPairs
    .map(
      (p) => `
      <div class="pair-item">
        <span class="pair-nums">${p.first} - ${p.second}</span>
        <span class="pair-prob">${p.combinedProbPct}%</span>
      </div>
    `
    )
    .join('');

  // Special Prize (Đề)
  const sp = pred.specialPrize;
  if (sp) {
    document.getElementById('specialPredBox').innerHTML = `
      <div class="sp-group">
        <span class="sp-label">Chạm Đề xác suất cao:</span>
        <div class="sp-pills-grid">
          ${sp.topTouches
            .map((t) => `<span class="mini-pill" title="Nghỉ ${t.touchGan} ngày">Chạm ${t.digit}</span>`)
            .join('')}
        </div>
      </div>
      <div class="sp-group">
        <span class="sp-label">Tổng Đề tiềm năng:</span>
        <div class="sp-pills-grid">
          ${sp.topSums
            .map((s) => `<span class="mini-pill" title="Gan ${s.gan} ngày">Tổng ${s.sum}</span>`)
            .join('')}
        </div>
      </div>
      <div class="sp-group">
        <span class="sp-label">Dàn 12 số Đặc Biệt chọn lọc:</span>
        <div class="de-grid">
          ${sp.topDeNumbers
            .map((d) => `<span class="de-chip" data-num="${d.number}">${d.number}</span>`)
            .join('')}
        </div>
      </div>
    `;
  }
}

function renderFactorBar(label, val) {
  return `
    <div class="fbar-row">
      <span>${label}</span>
      <div class="fbar-track"><div class="fbar-fill" style="width:${val}%"></div></div>
      <span class="mono">${val}</span>
    </div>
  `;
}

function populateDateDropdown(dates, activeDate) {
  const sel = document.getElementById('drawDateSelect');
  sel.innerHTML = dates
    .map(
      (d) =>
        `<option value="${d.date}" ${d.date === activeDate ? 'selected' : ''}>${d.label} — ĐB: ${d.special}</option>`
    )
    .join('');
}

function formatPrizeNumHTML(numStr) {
  if (!numStr || numStr.length < 2) return numStr;
  const prefix = numStr.slice(0, -2);
  const tail = numStr.slice(-2);
  return `<span class="prize-num" data-num="${tail}" title="Xem thống kê số ${tail}">${prefix}<span class="loto-tail">${tail}</span></span>`;
}

function renderPrizeBoard(draw) {
  document.getElementById('drawTitleDate').textContent = draw.dateFormatted;
  const rows = [
    { label: 'Đặc Biệt', cls: 'prize-special', items: [draw.special] },
    { label: 'Giải Nhất', cls: '', items: [draw.prize1] },
    { label: 'Giải Nhì', cls: '', items: draw.prize2 },
    { label: 'Giải Ba', cls: '', items: draw.prize3 },
    { label: 'Giải Tư', cls: '', items: draw.prize4 },
    { label: 'Giải Năm', cls: '', items: draw.prize5 },
    { label: 'Giải Sáu', cls: '', items: draw.prize6 },
    { label: 'Giải Bảy', cls: 'prize-g7', items: draw.prize7 }
  ];

  const tbody = document.querySelector('#prizeTable tbody');
  tbody.innerHTML = rows
    .map(
      (r) => {
        const items = r.items || [];
        return `
      <tr class="${r.cls}">
        <td class="prize-tier-name">${r.label}</td>
        <td>
          <div class="prize-nums-wrap tier-count-${items.length}">
            ${items.map(formatPrizeNumHTML).join('')}
          </div>
        </td>
      </tr>
    `;
      }
    )
    .join('');

  // Head & Tail tables
  const headEl = document.getElementById('headBoard');
  const tailEl = document.getElementById('tailBoard');
  headEl.innerHTML = draw.headTail.heads
    .map((arr, idx) => `<tr><td>${idx}</td><td>${arr.length ? arr.join(', ') : '-'}</td></tr>`)
    .join('');
  tailEl.innerHTML = draw.headTail.tails
    .map((arr, idx) => `<tr><td>${idx}</td><td>${arr.length ? arr.join(', ') : '-'}</td></tr>`)
    .join('');

  // Update prev/next buttons
  const idx = state.recentDates.findIndex((d) => d.date === draw.date);
  document.getElementById('btnPrevDraw').disabled = idx === -1 || idx >= state.recentDates.length - 1;
  document.getElementById('btnNextDraw').disabled = idx <= 0;
}

async function loadDrawByDate(dateStr) {
  try {
    const res = await fetch(`/api/draw?date=${encodeURIComponent(dateStr)}`);
    const json = await res.json();
    if (!json.ok) throw new Error(json.error);
    state.currentDrawDate = json.draw.date;
    document.getElementById('drawDateSelect').value = json.draw.date;
    renderPrizeBoard(json.draw);
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderHeatmapAndFreq(stats) {
  const list = stats.heatmap00to99;
  const flashesArr = list.map((x) => x.windowTotalFlashes);
  const minF = Math.min(...flashesArr);
  const maxF = Math.max(...flashesArr);
  const span = maxF - minF || 1;

  const grid = document.getElementById('heatmapGrid');
  grid.innerHTML = list
    .map((item) => {
      const ratio = (item.windowTotalFlashes - minF) / span;
      let cls = 'hm-cold';
      if (ratio >= 0.72) cls = 'hm-hot';
      else if (ratio >= 0.48) cls = 'hm-warm';
      else if (ratio >= 0.25) cls = 'hm-mid';

      return `
        <div class="hm-cell ${cls}" data-num="${item.number}" title="Số ${item.number}: ${item.windowTotalFlashes} nháy | XS kỳ tới: ${item.probabilityPct}%">
          <div class="hm-num">${item.number}</div>
          <div class="hm-meta">${item.windowTotalFlashes} nháy</div>
        </div>
      `;
    })
    .join('');

  const topMax = stats.topFrequent[0]?.windowTotalFlashes || 1;
  document.getElementById('topFreqBars').innerHTML = stats.topFrequent
    .map(
      (item) => `
      <div class="hbar-row" data-num="${item.number}">
        <span class="hbar-num">${item.number}</span>
        <div class="hbar-track"><div class="hbar-fill" style="width:${Math.round((item.windowTotalFlashes / topMax) * 100)}%"></div></div>
        <span class="hbar-val">${item.windowTotalFlashes} nháy (${item.windowAppearDays} kỳ)</span>
      </div>
    `
    )
    .join('');

  document.getElementById('leastFreqBars').innerHTML = stats.leastFrequent
    .map(
      (item) => `
      <div class="hbar-row" data-num="${item.number}">
        <span class="hbar-num">${item.number}</span>
        <div class="hbar-track"><div class="hbar-fill cold" style="width:${Math.max(8, Math.round((item.windowTotalFlashes / topMax) * 100))}%"></div></div>
        <span class="hbar-val">${item.windowTotalFlashes} nháy (${item.windowAppearDays} kỳ)</span>
      </div>
    `
    )
    .join('');
}

function renderLoGanTable(loGanList) {
  const tbody = document.querySelector('#loGanTable tbody');
  if (!loGanList.length) {
    tbody.innerHTML = `<tr><td colspan="7">Không có số nào gan trên 6 ngày.</td></tr>`;
    return;
  }
  tbody.innerHTML = loGanList
    .map((item) => {
      const color =
        item.ganRatioPct >= 90 ? '#ef4444' : item.ganRatioPct >= 75 ? '#f59e0b' : '#3b82f6';
      const badgeCls =
        item.status === 'Vượt ngưỡng cực đại'
          ? 'badge-danger'
          : item.status === 'Sát cực đại'
          ? 'badge-warn'
          : 'badge-ok';

      return `
        <tr>
          <td data-label="Con số"><span class="hbar-num" style="cursor:pointer" data-num="${item.number}">${item.number}</span></td>
          <td data-label="Chưa về" class="mono"><strong>${item.currentGan}</strong> ngày</td>
          <td data-label="Gan cực đại" class="mono">${item.maxGan} ngày</td>
          <td data-label="Tỷ lệ chạm đỉnh">
            <span>
              <span class="gan-progress">
                <span class="gan-progress-fill" style="display:block;width:${item.ganRatioPct}%;background:${color}"></span>
              </span>
              <span class="mono">${item.ganRatioPct}%</span>
            </span>
          </td>
          <td data-label="Chu kỳ TB" class="mono">${item.avgCycle} ngày</td>
          <td data-label="Về gần nhất" class="mono">${item.lastSeenDate || '-'}</td>
          <td data-label="Trạng thái"><span class="badge-status ${badgeCls}">${item.status}</span></td>
        </tr>
      `;
    })
    .join('');
}

function renderVerticalChart(elId, values, labelPrefix, barClass = '') {
  const maxVal = Math.max(...values, 1);
  document.getElementById(elId).innerHTML = values
    .map((v, idx) => {
      const hPct = Math.max(6, Math.round((v / maxVal) * 100));
      return `
        <div class="vbar-col" title="${labelPrefix}${idx}: ${v} lần">
          <span class="vbar-count">${v}</span>
          <div class="vbar-bar ${barClass}" style="height:${hPct}%"></div>
          <span class="vbar-label">${idx}</span>
        </div>
      `;
    })
    .join('');
}

function renderDistributions(dist) {
  renderVerticalChart('chartLotoHeads', dist.heads, 'Đầu ', '');
  renderVerticalChart('chartLotoTails', dist.tails, 'Đuôi ', 'alt');
  renderVerticalChart('chartDeSums', dist.deSums, 'Tổng ', 'gold');

  const totalLoto = dist.parityLoto.even + dist.parityLoto.odd || 1;
  const evenLotoPct = ((dist.parityLoto.even / totalLoto) * 100).toFixed(1);
  const oddLotoPct = (100 - Number(evenLotoPct)).toFixed(1);

  const totalDe = dist.parityDe.even + dist.parityDe.odd || 1;
  const evenDePct = ((dist.parityDe.even / totalDe) * 100).toFixed(1);
  const oddDePct = (100 - Number(evenDePct)).toFixed(1);

  document.getElementById('paritySummaryBox').innerHTML = `
    <div>
      <div class="parity-item-title">
        <span><strong>Lô Tô 27 giải:</strong> Chẵn ${evenLotoPct}% (${dist.parityLoto.even})</span>
        <span>Lẻ ${oddLotoPct}% (${dist.parityLoto.odd})</span>
      </div>
      <div class="split-bar">
        <div class="split-even" style="width:${evenLotoPct}%"></div>
        <div class="split-odd" style="width:${oddLotoPct}%"></div>
      </div>
    </div>
    <div>
      <div class="parity-item-title">
        <span><strong>Giải Đặc Biệt (Đề):</strong> Chẵn ${evenDePct}% (${dist.parityDe.even})</span>
        <span>Lẻ ${oddDePct}% (${dist.parityDe.odd})</span>
      </div>
      <div class="split-bar">
        <div class="split-even" style="width:${evenDePct}%"></div>
        <div class="split-odd" style="width:${oddDePct}%"></div>
      </div>
    </div>
  `;
}

function renderCoOccurringPairs(pairs) {
  const tbody = document.querySelector('#coPairsTable tbody');
  tbody.innerHTML = pairs
    .map(
      (p) => `
      <tr>
        <td class="mono"><strong>${p.pair}</strong></td>
        <td class="mono">${p.togetherDays} kỳ</td>
        <td class="mono">${p.ratePct}%</td>
        <td><span class="badge-status badge-ok">${p.lift}x</span></td>
      </tr>
    `
    )
    .join('');
}

function renderBacktestAndLogs(backtest, logs) {
  const btBody = document.querySelector('#backtestTable tbody');
  if (!backtest) {
    btBody.innerHTML = `<tr><td colspan="3">Cần ít nhất 40 kỳ lịch sử để chạy kiểm định.</td></tr>`;
  } else {
    btBody.innerHTML = backtest.records
      .map((rec) => {
        const hitMap = new Map(rec.hitDetails.map((h) => [h.number, h.flashes]));
        const chips = rec.top10Predicted
          .map((n) => {
            const fl = hitMap.get(n);
            return `<span class="bt-chip ${fl ? 'hit' : ''}" data-num="${n}">${n}${fl > 1 ? ` (${fl}x)` : ''}</span>`;
          })
          .join('');
        const summary =
          rec.hitsCount > 0
            ? `<span class="badge-status badge-ok">Trúng ${rec.hitsCount} số (${rec.flashesCount} nháy)</span>`
            : `<span class="badge-status badge-danger">Trượt</span>`;
        return `
          <tr>
            <td data-label="Ngày quay" class="mono">${rec.dateFormatted}</td>
            <td data-label="Top 10 Dự đoán" class="cell-full"><div>${chips}</div></td>
            <td data-label="Kết quả">${summary}</td>
          </tr>
        `;
      })
      .join('');
  }

  const logBody = document.querySelector('#syncLogsTable tbody');
  logBody.innerHTML = (logs || [])
    .map(
      (l) => `
      <tr>
        <td data-label="Thời gian" class="mono">${l.vnTime || '-'}</td>
        <td data-label="Nguồn">${l.trigger}</td>
        <td data-label="Kỳ mới nhất" class="mono">${l.latestDate || '-'} (+${l.addedCount || 0})</td>
        <td data-label="Trạng thái">
          <span class="badge-status ${l.status === 'success' ? 'badge-ok' : 'badge-warn'}">
            ${l.status === 'success' ? 'Thành công' : 'Cảnh báo'}
          </span>
        </td>
      </tr>
    `
    )
    .join('');
}

async function openNumberDetailModal(num) {
  const modal = document.getElementById('numberModal');
  const body = document.getElementById('numberModalBody');
  document.getElementById('modalNumBadge').textContent = num;
  document.getElementById('modalNumTitle').textContent = `Hồ sơ xác suất & chu kỳ số ${num}`;
  document.getElementById('modalNumSubtitle').textContent = 'Đang tải phân tích...';
  body.innerHTML = '<p class="muted">Đang tính toán dữ liệu...</p>';
  modal.classList.remove('hidden');

  try {
    const res = await fetch(`/api/number/${num}?window=${state.windowSize}`);
    const json = await res.json();
    if (!json.ok) throw new Error(json.error);
    const d = json.detail;

    document.getElementById('modalNumSubtitle').textContent =
      `Hạng dự đoán kỳ tới: #${d.rank}/100 • Xác suất ước lượng: ${d.probabilityPct}%`;

    body.innerHTML = `
      <div class="modal-kpi-grid mb-16">
        <div class="subcard">
          <div class="kpi-label">Tần suất (${state.windowSize} kỳ)</div>
          <div class="kpi-value mono">${d.windowTotalFlashes} nháy</div>
          <div class="kpi-sub">${d.windowAppearDays} kỳ về (${d.appearRatePct}%)</div>
        </div>
        <div class="subcard">
          <div class="kpi-label">Gan hiện tại</div>
          <div class="kpi-value mono">${d.currentGan} ngày</div>
          <div class="kpi-sub">Cực đại: ${d.maxGan} ngày</div>
        </div>
        <div class="subcard">
          <div class="kpi-label">Chu kỳ TB</div>
          <div class="kpi-value mono">${d.avgCycle} ngày</div>
          <div class="kpi-sub">Độ lệch: ±${d.stdCycle}</div>
        </div>
        <div class="subcard">
          <div class="kpi-label">Điểm tổng hợp</div>
          <div class="kpi-value mono text-emerald">${d.compositeScore}</div>
          <div class="kpi-sub">Thang 100</div>
        </div>
      </div>

      <h4 class="mb-12">Nhận định xác suất cho kỳ tiếp theo:</h4>
      <ul class="spot-reasons mb-16">
        ${d.reasons.map((r) => `<li>${r}</li>`).join('')}
      </ul>

      <h4>Lịch sử xuất hiện 30 kỳ quay gần nhất:</h4>
      <div class="timeline-strip mb-16">
        ${d.last30Timeline
          .map(
            (t) => `
            <div class="tl-box ${t.flashes > 0 ? 'hit' : ''}" title="Ngày ${t.date}: ${t.flashes} nháy">
              <div>${t.date.slice(8, 10)}/${t.date.slice(5, 7)}</div>
              <div>${t.flashes > 0 ? `${t.flashes}x` : '-'}</div>
            </div>
          `
          )
          .join('')}
      </div>

      <h4 class="mb-12">Bạc nhớ Markov: Sau khi ${num} về, kỳ hôm sau hay nổ:</h4>
      <div class="followers-grid">
        ${d.topFollowers
          .map(
            (f) =>
              `<span class="mini-pill" data-num="${f.number}">Số ${f.number}: ${f.ratePct}% (${f.count}l)</span>`
          )
          .join('')}
      </div>
    `;
  } catch (err) {
    body.innerHTML = `<p class="text-crimson">${err.message}</p>`;
  }
}

function setupEventListeners() {
  // Live clock & countdown
  setInterval(updateLiveClockAndCountdown, 1000);
  updateLiveClockAndCountdown();

  // Window size selector
  document.getElementById('windowSelect').addEventListener('change', (e) => {
    state.windowSize = Number(e.target.value);
    fetchDashboard();
  });

  // Sync Now button
  document.getElementById('btnSyncNow').addEventListener('click', async () => {
    const btn = document.getElementById('btnSyncNow');
    const txt = document.getElementById('syncBtnText');
    btn.disabled = true;
    txt.textContent = 'Đang đồng bộ...';
    try {
      const res = await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || 'Đồng bộ thất bại');
      showToast(
        `Đã đồng bộ thành công! Kỳ mới nhất: ${json.result.latestDate} (+${json.result.addedCount} kỳ mới)`
      );
      await fetchDashboard();
    } catch (err) {
      showToast(`Lỗi đồng bộ: ${err.message}`, true);
    } finally {
      btn.disabled = false;
      txt.textContent = 'Cập nhật ngay';
    }
  });

  // Date selector & prev/next navigation
  document.getElementById('drawDateSelect').addEventListener('change', (e) => {
    loadDrawByDate(e.target.value);
  });

  document.getElementById('btnPrevDraw').addEventListener('click', () => {
    const idx = state.recentDates.findIndex((d) => d.date === state.currentDrawDate);
    if (idx !== -1 && idx < state.recentDates.length - 1) {
      loadDrawByDate(state.recentDates[idx + 1].date);
    }
  });

  document.getElementById('btnNextDraw').addEventListener('click', () => {
    const idx = state.recentDates.findIndex((d) => d.date === state.currentDrawDate);
    if (idx > 0) {
      loadDrawByDate(state.recentDates[idx - 1].date);
    }
  });

  // Tabs switching
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
    });
  });

  // Delegated click for any [data-num] badge -> open Number Detail modal
  document.body.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close]');
    if (closeBtn) {
      document.getElementById(closeBtn.dataset.close).classList.add('hidden');
      return;
    }
    if (e.target.classList.contains('modal-backdrop')) {
      e.target.classList.add('hidden');
      return;
    }
    const numEl = e.target.closest('[data-num]');
    if (numEl) {
      openNumberDetailModal(numEl.dataset.num);
    }
  });

  // Schedule modal open & save
  document.getElementById('btnOpenSchedule').addEventListener('click', () => {
    if (state.scheduler?.config) {
      document.getElementById('cfgAutoEnabled').checked = state.scheduler.config.autoSyncEnabled;
      document.getElementById('cfgHour').value = state.scheduler.config.syncHour;
      document.getElementById('cfgMinute').value = state.scheduler.config.syncMinute;
    }
    document.getElementById('scheduleModal').classList.remove('hidden');
  });

  document.getElementById('scheduleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      autoSyncEnabled: document.getElementById('cfgAutoEnabled').checked,
      syncHour: Number(document.getElementById('cfgHour').value),
      syncMinute: Number(document.getElementById('cfgMinute').value)
    };
    try {
      const res = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error);
      state.scheduler = json.scheduler;
      state.secondsUntilNext = json.scheduler.secondsUntilNext;
      document.getElementById('scheduleModal').classList.add('hidden');
      showToast(
        `Đã lưu lịch tự động cập nhật lúc ${String(payload.syncHour).padStart(2, '0')}:${String(
          payload.syncMinute
        ).padStart(2, '0')} hàng ngày!`
      );
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Manual Draw Input modal
  document.getElementById('btnOpenManual').addEventListener('click', () => {
    document.getElementById('manDate').value = new Date().toISOString().slice(0, 10);
    document.getElementById('manualModal').classList.remove('hidden');
  });

  document.getElementById('manualForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const splitNums = (id) =>
      document
        .getElementById(id)
        .value.split(/[\s,\-;]+/)
        .map((s) => s.trim())
        .filter(Boolean);

    const payload = {
      date: document.getElementById('manDate').value,
      special: document.getElementById('manSpecial').value.trim(),
      prize1: document.getElementById('manP1').value.trim(),
      prize2: splitNums('manP2'),
      prize3: splitNums('manP3'),
      prize4: splitNums('manP4'),
      prize5: splitNums('manP5'),
      prize6: splitNums('manP6'),
      prize7: splitNums('manP7')
    };

    try {
      const res = await fetch('/api/manual-draw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error);
      document.getElementById('manualModal').classList.add('hidden');
      showToast(`Đã lưu kết quả ngày ${payload.date} và cập nhật dự đoán mới!`);
      await fetchDashboard();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Local SSE helper (only enabled when running stateful Node server locally)
}

function connectLocalSSE() {
  if (state.sseConnected || state.serverless) return;
  state.sseConnected = true;
  const evtSource = new EventSource('/api/events');
  evtSource.addEventListener('sync-complete', (ev) => {
    try {
      const info = JSON.parse(ev.data);
      showToast(`⚡ Đã tự động cập nhật dữ liệu mới (${info.latestDate || 'XSMB'}) và tổng hợp lại dự đoán!`);
      fetchDashboard();
    } catch {
      fetchDashboard();
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  setupEventListeners();
  fetchDashboard();
});
