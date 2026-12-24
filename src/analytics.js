const ALL_NUMBERS = Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0'));
const DAY_NAMES_VI = [
  'Chủ Nhật',
  'Thứ Hai',
  'Thứ Ba',
  'Thứ Tư',
  'Thứ Năm',
  'Thứ Sáu',
  'Thứ Bảy'
];

function addDaysISO(dateStr, days = 1) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function getDayOfWeekIndex(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function formatDateVN(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-');
  const dow = DAY_NAMES_VI[getDayOfWeekIndex(dateStr)];
  return `${d}/${m}/${y} (${dow})`;
}

function minMaxNormalize(valuesObj) {
  const vals = Object.values(valuesObj);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const out = {};
  for (const [k, v] of Object.entries(valuesObj)) {
    out[k] = (v - min) / span;
  }
  return out;
}

/**
 * Core probabilistic scoring function on a slice of historical draws (chronological)
 * Used both for live next-day prediction and walk-forward backtesting.
 */
function computeProbabilisticScores(draws, windowSize = 100) {
  const totalCount = draws.length;
  if (totalCount === 0) return null;

  const recentDraws = draws.slice(-Math.min(windowSize, totalCount));
  const W = recentDraws.length;
  const latestDraw = draws[totalCount - 1];
  const nextDate = addDaysISO(latestDraw.date, 1);
  const nextDow = getDayOfWeekIndex(nextDate);

  // Precompute sets of unique 2-digit loto per draw across entire history
  const drawSets = draws.map((d) => {
    const counts = new Map();
    for (const num of d.loto || []) {
      counts.set(num, (counts.get(num) || 0) + 1);
    }
    return {
      date: d.date,
      dow: getDayOfWeekIndex(d.date),
      de: d.de || (d.special ? d.special.slice(-2) : '00'),
      counts,
      set: new Set(counts.keys())
    };
  });

  const recentSets = drawSets.slice(-W);
  const baselineDayProb = 1 - Math.pow(99 / 100, 27); // ~0.23774 (23.77%)

  // 1. Frequency, EWMA Momentum, Cycle / Gan stats across history & window
  const statsByNum = {};
  const rawEwma = {};
  const rawCycleHazard = {};
  const rawMarkov = {};
  const rawDow = {};

  // Head & Tail momentum in last 30 draws
  const last30 = drawSets.slice(-Math.min(30, totalCount));
  const headHits30 = Array(10).fill(0);
  const tailHits30 = Array(10).fill(0);
  let totalFlashes30 = 0;
  for (const ds of last30) {
    for (const [num, c] of ds.counts.entries()) {
      headHits30[Number(num[0])] += c;
      tailHits30[Number(num[1])] += c;
      totalFlashes30 += c;
    }
  }

  // Day-of-week subset across full history
  const dowDraws = drawSets.filter((ds) => ds.dow === nextDow);
  const dowTotal = dowDraws.length || 1;

  for (const num of ALL_NUMBERS) {
    // Window frequency
    let windowAppearDays = 0;
    let windowTotalFlashes = 0;
    let last10Flashes = 0;
    let ewma = 0;
    let ewmaWeightSum = 0;

    for (let idx = 0; idx < W; idx++) {
      const ds = recentSets[idx];
      const age = W - 1 - idx; // 0 = latest draw
      const weight = Math.pow(0.955, age);
      ewmaWeightSum += weight;
      const c = ds.counts.get(num) || 0;
      if (c > 0) {
        windowAppearDays++;
        windowTotalFlashes += c;
        ewma += weight * Math.min(c, 2); // cap multi-flash spike slightly
        if (age < 10) last10Flashes += c;
      }
    }

    // Full history cycle & Gan calculation
    let currentGan = 0;
    let foundLatest = false;
    let maxGan = 0;
    let runningGap = 0;
    const gaps = [];
    let lastSeenDate = null;

    for (let i = 0; i < totalCount; i++) {
      if (drawSets[i].set.has(num)) {
        gaps.push(runningGap);
        if (runningGap > maxGan) maxGan = runningGap;
        runningGap = 0;
        lastSeenDate = drawSets[i].date;
      } else {
        runningGap++;
      }
    }
    currentGan = runningGap;
    if (currentGan > maxGan) maxGan = currentGan;

    const avgCycle =
      gaps.length > 0
        ? gaps.reduce((s, x) => s + x, 0) / gaps.length
        : 3.2; // theoretical mean gap (1 - p)/p ≈ 3.206 days
    const variance =
      gaps.length > 1
        ? gaps.reduce((s, x) => s + Math.pow(x - avgCycle, 2), 0) / gaps.length
        : 4.0;
    const stdCycle = Math.max(Math.sqrt(variance), 1.0);

    // Empirical Survival / Cycle Hazard score:
    // Numbers resting around 0.6x..1.45x of their natural average cycle (usually 2..6 days)
    // have strong empirical rebound rate, while deep-gan outliers (> maxGan*0.8 or >= 13 days) are penalized as risky "lô gan".
    let hazardScore = 0;
    if (currentGan === 0) {
      // "Lô rơi" (appeared today -> chance to repeat tomorrow)
      const repeatHits = countFollowUp(drawSets, num, num);
      hazardScore = repeatHits.prob;
    } else if (currentGan <= 12) {
      // Bell-shaped hazard peaking slightly above avgCycle
      const targetPeak = Math.min(Math.max(avgCycle * 1.05, 2.5), 7.5);
      const z = (currentGan - targetPeak) / (stdCycle * 0.95);
      hazardScore = baselineDayProb * (0.85 + 0.55 * Math.exp(-0.5 * z * z));
    } else {
      // Deep Lô Gan penalty (still tracked separately in Lô Gan table)
      hazardScore = baselineDayProb * Math.max(0.35, 0.85 - (currentGan - 12) * 0.04);
    }

    // Day-of-week historical affinity
    let dowAppear = 0;
    for (const ds of dowDraws) {
      if (ds.set.has(num)) dowAppear++;
    }
    const dowProb = (dowAppear + 1.5) / (dowTotal + 6.3);

    rawEwma[num] = ewma / (ewmaWeightSum || 1);
    rawCycleHazard[num] = hazardScore;
    rawDow[num] = dowProb;

    statsByNum[num] = {
      number: num,
      windowAppearDays,
      windowTotalFlashes,
      appearRatePct: Number(((windowAppearDays / W) * 100).toFixed(1)),
      last10Flashes,
      currentGan,
      maxGan,
      avgCycle: Number(avgCycle.toFixed(2)),
      stdCycle: Number(stdCycle.toFixed(2)),
      lastSeenDate,
      dowProbPct: Number((dowProb * 100).toFixed(1))
    };
  }

  // 2. Lag-1 Markov Conditional Transition Probability given latestDraw's winning numbers
  const todayTriggers = Array.from(drawSets[totalCount - 1].set);
  const triggerAppearCounts = {};
  const followMatrix = {};
  for (const trig of todayTriggers) {
    triggerAppearCounts[trig] = 0;
    followMatrix[trig] = Object.create(null);
  }

  for (let t = 0; t < totalCount - 1; t++) {
    const curSet = drawSets[t].set;
    const nextSet = drawSets[t + 1].set;
    for (let k = 0; k < todayTriggers.length; k++) {
      const trig = todayTriggers[k];
      if (curSet.has(trig)) {
        triggerAppearCounts[trig]++;
        const fm = followMatrix[trig];
        for (const nextNum of nextSet) {
          fm[nextNum] = (fm[nextNum] || 0) + 1;
        }
      }
    }
  }

  const bestTriggerFor = {};
  for (const candidate of ALL_NUMBERS) {
    let weightedSum = 0;
    let weightTotal = 0;
    let bestTrig = null;
    let bestTrigProb = 0;
    let bestTrigCount = 0;

    for (const trig of todayTriggers) {
      const baseCnt = triggerAppearCounts[trig];
      if (baseCnt < 5) continue;
      const followCnt = followMatrix[trig][candidate] || 0;
      // Bayesian / Laplace smoothed conditional probability towards baseline 0.2377
      const priorStrength = 8;
      const smoothedProb =
        (followCnt + priorStrength * baselineDayProb) / (baseCnt + priorStrength);
      const lift = smoothedProb / baselineDayProb;
      const w = Math.max(1, lift * lift);
      weightedSum += smoothedProb * w;
      weightTotal += w;

      if (baseCnt >= 12 && smoothedProb > bestTrigProb) {
        bestTrigProb = smoothedProb;
        bestTrig = trig;
        bestTrigCount = followCnt;
      }
    }

    rawMarkov[candidate] =
      weightTotal > 0 ? weightedSum / weightTotal : baselineDayProb;
    if (bestTrig) {
      bestTriggerFor[candidate] = {
        trigger: bestTrig,
        followCount: bestTrigCount,
        triggerTotal: triggerAppearCounts[bestTrig],
        rawProbPct: Number(((bestTrigCount / triggerAppearCounts[bestTrig]) * 100).toFixed(1)),
        smoothedProbPct: Number((bestTrigProb * 100).toFixed(1))
      };
    }
  }

  // Normalize sub-scores (0..1) and combine into calibrated probability estimate
  const normEwma = minMaxNormalize(rawEwma);
  const normCycle = minMaxNormalize(rawCycleHazard);
  const normMarkov = minMaxNormalize(rawMarkov);
  const normDow = minMaxNormalize(rawDow);

  const avgDigitShare = (totalFlashes30 || 1) / 10;
  const rawDigitScore = {};
  for (const num of ALL_NUMBERS) {
    const h = Number(num[0]);
    const t = Number(num[1]);
    const rev = `${num[1]}${num[0]}`;
    const revRecentBoost = drawSets[totalCount - 1].set.has(rev) && rev !== num ? 0.25 : 0;
    rawDigitScore[num] =
      0.4 * (headHits30[h] / avgDigitShare) +
      0.4 * (tailHits30[t] / avgDigitShare) +
      revRecentBoost;
  }
  const normDigit = minMaxNormalize(rawDigitScore);

  const ranked = ALL_NUMBERS.map((num) => {
    const sEwma = normEwma[num];
    const sCycle = normCycle[num];
    const sMarkov = normMarkov[num];
    const sDow = normDow[num];
    const sDigit = normDigit[num];

    // Weighted Ensemble Index (0..100)
    const compositeIndex =
      (0.27 * sMarkov +
        0.26 * sEwma +
        0.24 * sCycle +
        0.13 * sDow +
        0.10 * sDigit) *
      100;

    // Calibrated Empirical Probability % (anchored around theoretical 23.77% baseline, spanning ~14% to ~44%)
    const calibratedProb = Math.min(
      46.5,
      Math.max(
        11.0,
        baselineDayProb * 100 * (0.62 + 0.82 * (compositeIndex / 100))
      )
    );

    const st = statsByNum[num];
    const trigInfo = bestTriggerFor[num] || null;
    const reasons = [];

    if (trigInfo && trigInfo.rawProbPct >= 28) {
      reasons.push(
        `Bạc nhớ Markov: Sau khi ${trigInfo.trigger} về, số ${num} xuất hiện ${trigInfo.followCount}/${trigInfo.triggerTotal} lần (${trigInfo.rawProbPct}%)`
      );
    }
    if (st.last10Flashes >= 4) {
      reasons.push(`Phong độ cao: Nổ ${st.last10Flashes} nháy trong 10 kỳ gần nhất`);
    } else if (st.appearRatePct >= 27) {
      reasons.push(`Tần suất ổn định: Về ${st.windowAppearDays}/${W} kỳ (${st.appearRatePct}%)`);
    }
    if (st.currentGan > 0 && Math.abs(st.currentGan - st.avgCycle) <= 1.6) {
      reasons.push(
        `Đúng điểm rơi chu kỳ: Nghỉ ${st.currentGan} ngày (chu kỳ TB ${st.avgCycle} ngày)`
      );
    } else if (st.currentGan === 0) {
      reasons.push(`Cầu lô rơi: Vừa nổ kỳ gần nhất (${formatDateShort(latestDraw.date)})`);
    }
    const rev = `${num[1]}${num[0]}`;
    if (rev !== num && drawSets[totalCount - 1].set.has(rev)) {
      reasons.push(`Cầu lộn đối xứng: Số đảo ${rev} vừa xuất hiện hôm qua`);
    }
    if (st.dowProbPct >= 27) {
      reasons.push(
        `Tương thích ${DAY_NAMES_VI[nextDow]}: Tỷ lệ về đạt ${st.dowProbPct}%`
      );
    }
    if (reasons.length === 0) {
      reasons.push(`Cân bằng đầu ${num[0]} - đuôi ${num[1]} và xác suất tổng hợp ổn định`);
    }

    return {
      ...st,
      compositeScore: Number(compositeIndex.toFixed(1)),
      probabilityPct: Number(calibratedProb.toFixed(1)),
      breakdown: {
        markov: Math.round(sMarkov * 100),
        frequency: Math.round(sEwma * 100),
        cycle: Math.round(sCycle * 100),
        dayOfWeek: Math.round(sDow * 100),
        headTail: Math.round(sDigit * 100)
      },
      bestTrigger: trigInfo,
      reasons
    };
  });

  ranked.sort((a, b) => b.compositeScore - a.compositeScore);
  ranked.forEach((item, i) => {
    item.rank = i + 1;
  });

  return {
    nextDate,
    nextDateFormatted: formatDateVN(nextDate),
    nextDayName: DAY_NAMES_VI[nextDow],
    basedOnDate: latestDraw.date,
    basedOnDateFormatted: formatDateVN(latestDraw.date),
    windowUsed: W,
    totalHistoricalDraws: totalCount,
    baselineProbPct: Number((baselineDayProb * 100).toFixed(2)),
    ranked
  };
}

function countFollowUp(drawSets, fromNum, toNum) {
  let base = 0;
  let follow = 0;
  for (let i = 0; i < drawSets.length - 1; i++) {
    if (drawSets[i].set.has(fromNum)) {
      base++;
      if (drawSets[i + 1].set.has(toNum)) follow++;
    }
  }
  const prob = (follow + 2 * 0.2377) / (base + 2);
  return { base, follow, prob };
}

function formatDateShort(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-');
  return `${d}/${m}`;
}

/**
 * Predict Special Prize (Giải Đặc Biệt - Đề 2 số cuối) based on historical Đề distribution
 */
function computeSpecialPrizePrediction(draws) {
  const total = draws.length;
  if (total === 0) return null;

  const headGan = Array(10).fill(0);
  const tailGan = Array(10).fill(0);
  const sumGan = Array(10).fill(0);
  const touchCount100 = Array(10).fill(0);
  const sumCount100 = Array(10).fill(0);

  const recent100 = draws.slice(-Math.min(100, total));
  for (const d of recent100) {
    const de = d.de || d.special.slice(-2);
    const h = Number(de[0]);
    const t = Number(de[1]);
    const s = (h + t) % 10;
    touchCount100[h]++;
    if (t !== h) touchCount100[t]++;
    sumCount100[s]++;
  }

  for (let digit = 0; digit <= 9; digit++) {
    let hg = 0;
    for (let i = total - 1; i >= 0; i--) {
      if (Number(draws[i].de[0]) === digit) break;
      hg++;
    }
    headGan[digit] = hg;

    let tg = 0;
    for (let i = total - 1; i >= 0; i--) {
      if (Number(draws[i].de[1]) === digit) break;
      tg++;
    }
    tailGan[digit] = tg;

    let sg = 0;
    for (let i = total - 1; i >= 0; i--) {
      const de = draws[i].de;
      if ((Number(de[0]) + Number(de[1])) % 10 === digit) break;
      sg++;
    }
    sumGan[digit] = sg;
  }

  // Score Chạm (digit appearing in either tens or units of Special Prize)
  const touches = Array.from({ length: 10 }, (_, digit) => {
    const minGan = Math.min(headGan[digit], tailGan[digit]);
    // Expected gap for a touch (19/100 = 19%) is ~4.26 days
    const cycleBoost = minGan >= 3 && minGan <= 14 ? 1.35 : minGan > 14 ? 1.15 : 0.85;
    const score = (touchCount100[digit] / Math.max(1, recent100.length)) * 100 * cycleBoost;
    return {
      digit,
      touchGan: minGan,
      headGan: headGan[digit],
      tailGan: tailGan[digit],
      count100: touchCount100[digit],
      score: Number(score.toFixed(1))
    };
  }).sort((a, b) => b.score - a.score);

  const topSums = Array.from({ length: 10 }, (_, s) => ({
    sum: s,
    gan: sumGan[s],
    count100: sumCount100[s],
    score: Number(((sumCount100[s] + 1) * (sumGan[s] >= 5 && sumGan <= 22 ? 1.3 : 0.9)).toFixed(1))
  })).sort((a, b) => b.score - a.score);

  // Score all 100 Đề candidates
  const last15De = new Set(draws.slice(-15).map((d) => d.de));
  const touchScoreMap = Object.fromEntries(touches.map((t) => [t.digit, t.score]));
  const sumScoreMap = Object.fromEntries(topSums.map((s) => [s.sum, s.score]));

  const deCandidates = ALL_NUMBERS.map((num) => {
    const h = Number(num[0]);
    const t = Number(num[1]);
    const sum = (h + t) % 10;
    let sc = touchScoreMap[h] * 0.42 + touchScoreMap[t] * 0.42 + sumScoreMap[sum] * 1.1;
    if (last15De.has(num)) sc *= 0.72; // avoid very recent exact repeat bias
    if (h === t) sc *= 0.88; // kép bằng slightly rarer heuristic
    return {
      number: num,
      sum,
      score: Number(sc.toFixed(1))
    };
  }).sort((a, b) => b.score - a.score);

  return {
    topTouches: touches.slice(0, 4),
    topSums: topSums.slice(0, 4),
    topDeNumbers: deCandidates.slice(0, 12),
    recentSpecialHistory: draws.slice(-10).reverse().map((d) => ({
      date: d.date,
      special: d.special,
      de: d.de,
      sum: (Number(d.de[0]) + Number(d.de[1])) % 10
    }))
  };
}

/**
 * Symmetric Pairs (Song Thủ Lô AB - BA)
 */
function computeTopSymmetricPairs(rankedList) {
  const byNum = new Map(rankedList.map((r) => [r.number, r]));
  const seen = new Set();
  const pairs = [];

  for (const item of rankedList) {
    const n = item.number;
    const rev = `${n[1]}${n[0]}`;
    if (n === rev) continue;
    const key = n < rev ? `${n}-${rev}` : `${rev}-${n}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const a = byNum.get(n);
    const b = byNum.get(rev);
    // Combined probability that at least one of (AB, BA) hits
    const pA = a.probabilityPct / 100;
    const pB = b.probabilityPct / 100;
    const combinedProb = (1 - (1 - pA) * (1 - pB)) * 100;
    const avgScore = (a.compositeScore * 0.55 + b.compositeScore * 0.45);

    pairs.push({
      pair: key,
      first: a.compositeScore >= b.compositeScore ? a.number : b.number,
      second: a.compositeScore >= b.compositeScore ? b.number : a.number,
      combinedProbPct: Number(combinedProb.toFixed(1)),
      score: Number(avgScore.toFixed(1))
    });
  }

  return pairs.sort((a, b) => b.score - a.score).slice(0, 6);
}

/**
 * Co-occurring pairs (Cặp lô hay về cùng nhau trong cùng 1 kỳ quay)
 */
function computeCoOccurringPairs(draws, windowSize = 100) {
  const recent = draws.slice(-Math.min(windowSize, draws.length));
  const pairCounts = new Map();
  const singleCounts = new Map();

  for (const d of recent) {
    const uniq = Array.from(new Set(d.loto || [])).sort();
    for (const u of uniq) {
      singleCounts.set(u, (singleCounts.get(u) || 0) + 1);
    }
    for (let i = 0; i < uniq.length; i++) {
      for (let j = i + 1; j < uniq.length; j++) {
        const key = `${uniq[i]} - ${uniq[j]}`;
        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
      }
    }
  }

  const W = recent.length || 1;
  const list = [];
  for (const [pair, count] of pairCounts.entries()) {
    if (count < 4) continue;
    const [a, b] = pair.split(' - ');
    const pA = (singleCounts.get(a) || 1) / W;
    const pB = (singleCounts.get(b) || 1) / W;
    const pAB = count / W;
    const lift = pAB / (pA * pB);
    list.push({
      pair,
      a,
      b,
      togetherDays: count,
      ratePct: Number((pAB * 100).toFixed(1)),
      lift: Number(lift.toFixed(2))
    });
  }

  return list
    .sort((x, y) => y.togetherDays - x.togetherDays || y.lift - x.lift)
    .slice(0, 12);
}

/**
 * Head / Tail / Sum / Parity distributions over selected window
 */
function computeDistributions(draws, windowSize = 100) {
  const recent = draws.slice(-Math.min(windowSize, draws.length));
  const heads = Array(10).fill(0);
  const tails = Array(10).fill(0);
  const deHeads = Array(10).fill(0);
  const deTails = Array(10).fill(0);
  const deSums = Array(10).fill(0);
  let evenLoto = 0;
  let oddLoto = 0;
  let evenDe = 0;
  let oddDe = 0;

  for (const d of recent) {
    for (const num of d.loto || []) {
      const h = Number(num[0]);
      const t = Number(num[1]);
      heads[h]++;
      tails[t]++;
      if (t % 2 === 0) evenLoto++;
      else oddLoto++;
    }
    const de = d.de || d.special.slice(-2);
    const dh = Number(de[0]);
    const dt = Number(de[1]);
    deHeads[dh]++;
    deTails[dt]++;
    deSums[(dh + dt) % 10]++;
    if (dt % 2 === 0) evenDe++;
    else oddDe++;
  }

  return {
    windowUsed: recent.length,
    heads,
    tails,
    deHeads,
    deTails,
    deSums,
    parityLoto: { even: evenLoto, odd: oddLoto },
    parityDe: { even: evenDe, odd: oddDe }
  };
}

/**
 * Walk-Forward Backtesting on last N draws (strictly out-of-sample)
 */
function runWalkForwardBacktest(draws, testDays = 15, windowSize = 100) {
  if (draws.length < 40) return null;
  const actualTestDays = Math.min(testDays, draws.length - 30);
  const startIdx = draws.length - actualTestDays;

  const records = [];
  let totalDistinctHitsTop10 = 0;
  let totalFlashesTop10 = 0;
  let daysWithAtLeastOneHit = 0;
  let daysWithTwoOrMoreHits = 0;
  let top3HitDays = 0;

  for (let idx = startIdx; idx < draws.length; idx++) {
    const historySlice = draws.slice(0, idx);
    const targetDraw = draws[idx];
    const pred = computeProbabilisticScores(historySlice, windowSize);
    const top10 = pred.ranked.slice(0, 10).map((x) => x.number);
    const top3 = top10.slice(0, 3);

    const actualCounts = new Map();
    for (const num of targetDraw.loto || []) {
      actualCounts.set(num, (actualCounts.get(num) || 0) + 1);
    }

    const hitDetails = [];
    let dayFlashes = 0;
    for (const pNum of top10) {
      if (actualCounts.has(pNum)) {
        const flashes = actualCounts.get(pNum);
        dayFlashes += flashes;
        hitDetails.push({ number: pNum, flashes });
      }
    }

    const top3Hit = top3.some((n) => actualCounts.has(n));
    if (top3Hit) top3HitDays++;
    if (hitDetails.length >= 1) daysWithAtLeastOneHit++;
    if (hitDetails.length >= 2) daysWithTwoOrMoreHits++;

    totalDistinctHitsTop10 += hitDetails.length;
    totalFlashesTop10 += dayFlashes;

    records.push({
      date: targetDraw.date,
      dateFormatted: formatDateVN(targetDraw.date),
      special: targetDraw.special,
      top3Predicted: top3,
      top10Predicted: top10,
      hitsCount: hitDetails.length,
      flashesCount: dayFlashes,
      hitDetails
    });
  }

  const avgHitsPerDay = totalDistinctHitsTop10 / actualTestDays;
  const avgFlashesPerDay = totalFlashesTop10 / actualTestDays;
  const randomExpectedDistinctTop10 = 10 * (1 - Math.pow(99 / 100, 27)); // 2.377

  return {
    testDays: actualTestDays,
    daysWithAtLeastOneHit,
    winDayRatePct: Number(((daysWithAtLeastOneHit / actualTestDays) * 100).toFixed(1)),
    daysWithTwoOrMoreHits,
    top3HitDays,
    top3WinRatePct: Number(((top3HitDays / actualTestDays) * 100).toFixed(1)),
    avgHitsPerDay: Number(avgHitsPerDay.toFixed(2)),
    avgFlashesPerDay: Number(avgFlashesPerDay.toFixed(2)),
    randomBaselineTop10: Number(randomExpectedDistinctTop10.toFixed(2)),
    records: records.reverse()
  };
}

/**
 * Detailed timeline and statistics for a single number 00..99
 */
function getNumberDetail(draws, numStr, windowSize = 100) {
  const num = String(numStr).padStart(2, '0');
  if (!ALL_NUMBERS.includes(num)) return null;

  const pred = computeProbabilisticScores(draws, windowSize);
  const item = pred.ranked.find((x) => x.number === num);

  const last30Timeline = draws.slice(-30).map((d) => {
    const flashes = (d.loto || []).filter((x) => x === num).length;
    return {
      date: d.date,
      flashes,
      isDe: d.de === num
    };
  });

  // Top numbers that usually appear the day AFTER `num` appears
  const drawSets = draws.map((d) => new Set(d.loto || []));
  let baseAppear = 0;
  const followMap = new Map();
  for (let i = 0; i < drawSets.length - 1; i++) {
    if (drawSets[i].has(num)) {
      baseAppear++;
      for (const nextNum of drawSets[i + 1]) {
        followMap.set(nextNum, (followMap.get(nextNum) || 0) + 1);
      }
    }
  }

  const topFollowers = Array.from(followMap.entries())
    .map(([nextNum, cnt]) => ({
      number: nextNum,
      count: cnt,
      ratePct: baseAppear > 0 ? Number(((cnt / baseAppear) * 100).toFixed(1)) : 0
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);

  return {
    ...item,
    totalHistoricalAppearances: baseAppear + (drawSets[drawSets.length - 1]?.has(num) ? 1 : 0),
    last30Timeline,
    topFollowers
  };
}

/**
 * Build complete dashboard payload (with in-memory caching keyed by latestDate + drawCount + windowSize)
 */
const analyticsCache = new Map();

function buildDashboardAnalytics(draws, windowSize = 100) {
  if (!draws || draws.length === 0) {
    return { empty: true };
  }
  const latest = draws[draws.length - 1];
  const cacheKey = `${latest.date}_${draws.length}_${latest.special}_${windowSize}`;
  if (analyticsCache.has(cacheKey)) {
    return analyticsCache.get(cacheKey);
  }

  const prediction = computeProbabilisticScores(draws, windowSize);
  const specialPrediction = computeSpecialPrizePrediction(draws);
  const topPairs = computeTopSymmetricPairs(prediction.ranked);
  const coOccurringPairs = computeCoOccurringPairs(draws, windowSize);
  const distributions = computeDistributions(draws, windowSize);
  const backtest = runWalkForwardBacktest(draws, 15, windowSize);

  // Build frequency tables & Lô Gan rankings
  const byNumber = [...prediction.ranked].sort((a, b) => a.number.localeCompare(b.number));
  const topFrequent = [...prediction.ranked]
    .sort((a, b) => b.windowTotalFlashes - a.windowTotalFlashes || b.windowAppearDays - a.windowAppearDays)
    .slice(0, 15);
  const leastFrequent = [...prediction.ranked]
    .sort((a, b) => a.windowTotalFlashes - b.windowTotalFlashes || a.windowAppearDays - b.windowAppearDays)
    .slice(0, 15);

  const loGanList = [...prediction.ranked]
    .filter((x) => x.currentGan >= 6)
    .sort((a, b) => b.currentGan - a.currentGan)
    .slice(0, 25)
    .map((x) => ({
      number: x.number,
      currentGan: x.currentGan,
      maxGan: x.maxGan,
      avgCycle: x.avgCycle,
      lastSeenDate: x.lastSeenDate,
      ganRatioPct: x.maxGan > 0 ? Math.min(100, Math.round((x.currentGan / x.maxGan) * 100)) : 0,
      status:
        x.currentGan >= x.maxGan
          ? 'Vượt ngưỡng cực đại'
          : x.currentGan >= x.maxGan * 0.8
          ? 'Sát cực đại'
          : 'Đang gan'
    }));

  // Head-tail table for latest draw
  const latestHeadTail = buildDrawHeadTail(latest);

  const result = {
    empty: false,
    meta: {
      totalDraws: draws.length,
      earliestDate: draws[0].date,
      latestDate: latest.date,
      latestDateFormatted: formatDateVN(latest.date),
      windowSize: prediction.windowUsed
    },
    latestDraw: {
      ...latest,
      dateFormatted: formatDateVN(latest.date),
      headTail: latestHeadTail
    },
    recentDates: draws
      .slice(-90)
      .reverse()
      .map((d) => ({
        date: d.date,
        label: formatDateVN(d.date),
        special: d.special
      })),
    prediction: {
      nextDate: prediction.nextDate,
      nextDateFormatted: prediction.nextDateFormatted,
      nextDayName: prediction.nextDayName,
      basedOnDate: prediction.basedOnDate,
      basedOnDateFormatted: prediction.basedOnDateFormatted,
      baselineProbPct: prediction.baselineProbPct,
      top3Spotlight: prediction.ranked.slice(0, 3),
      top12Loto: prediction.ranked.slice(0, 12),
      topSymmetricPairs: topPairs,
      specialPrize: specialPrediction
    },
    statistics: {
      heatmap00to99: byNumber,
      topFrequent,
      leastFrequent,
      loGanList,
      distributions,
      coOccurringPairs
    },
    backtest
  };

  if (analyticsCache.size > 12) analyticsCache.clear();
  analyticsCache.set(cacheKey, result);
  return result;
}

function buildDrawHeadTail(draw) {
  const heads = Array.from({ length: 10 }, () => []);
  const tails = Array.from({ length: 10 }, () => []);
  for (const num of draw.loto || []) {
    const h = Number(num[0]);
    const t = Number(num[1]);
    heads[h].push(num[1]);
    tails[t].push(num[0]);
  }
  for (let i = 0; i < 10; i++) {
    heads[i].sort();
    tails[i].sort();
  }
  return { heads, tails };
}

module.exports = {
  buildDashboardAnalytics,
  buildDrawHeadTail,
  getNumberDetail,
  formatDateVN,
  analyticsCache
};
