/* ============================================================
   标尺自动定位（纯函数，无 DOM 依赖）
   输入：gray = Uint8 灰度缓冲（行优先），w、h
   输出：[{ x1, x2, y, px, n, gap, kind, score }]

   支持两种标尺形态：
     1) 刻度式：一排共享基线的等距竖刻度，
        每隔 5 格有一根大刻度（更高）
     2) 实线式：一条细长水平实心线段
   ============================================================ */

function dkMedian(arr) {
  if (!arr.length) return 0;
  const a = arr.slice().sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/* 找横向暗带（整行大部分接近纯黑），实线式标尺通常在这类条带里 */
function dkDarkBands(gray, w, h, thr, frac) {
  thr = thr === undefined ? 26 : thr;
  frac = frac === undefined ? 0.8 : frac;
  const bands = [];
  let s = -1;
  for (let y = 0; y < h; y++) {
    let dark = 0;
    const off = y * w;
    for (let x = 0; x < w; x++) if (gray[off + x] < thr) dark++;
    const isDark = dark > w * frac;
    if (isDark && s < 0) s = y;
    if (!isDark && s >= 0) {
      if (y - s >= 16) bands.push([s, y - 1]);
      s = -1;
    }
  }
  if (s >= 0 && h - s >= 16) bands.push([s, h - 1]);
  return bands;
}

/* 逐列提取竖向亮游程，合并成"竖条"（刻度候选）。
   不按行带切分，因此不会把文字行混进来。 */
function dkColumnTicks(gray, w, h, thr, yStart, yEnd) {
  const finished = [];
  let open = [];
  const Y0 = yStart === undefined ? 0 : yStart;
  const Y1 = yEnd === undefined ? h - 1 : yEnd;
  for (let x = 0; x < w; x++) {
    const runs = [];
    let y = Y0;
    while (y <= Y1) {
      if (gray[y * w + x] <= thr) { y++; continue; }
      let y2 = y;
      while (y2 + 1 <= Y1 && gray[(y2 + 1) * w + x] > thr) y2++;
      const len = y2 - y + 1;
      if (len >= 7 && len <= 40) runs.push({ top: y, bot: y2 });
      y = y2 + 1;
    }
    const next = [];
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      let hit = null;
      for (let k = 0; k < open.length; k++) {
        const g = open[k];
        const lo = Math.max(g.top, r.top), hi = Math.min(g.bot, r.bot);
        if (hi >= lo && (hi - lo + 1) / Math.min(g.bot - g.top + 1, r.bot - r.top + 1) >= 0.5) {
          hit = g; break;
        }
      }
      if (hit) {
        hit.x1 = x; hit.lastX = x;
        if (r.top < hit.top) hit.top = r.top;
        if (r.bot > hit.bot) hit.bot = r.bot;
        next.push(hit);
      } else {
        next.push({ x0: x, x1: x, top: r.top, bot: r.bot, lastX: x });
      }
    }
    for (let k = 0; k < open.length; k++) {
      if (open[k].lastX < x && next.indexOf(open[k]) < 0) finished.push(open[k]);
    }
    open = next;
  }
  for (let k = 0; k < open.length; k++) finished.push(open[k]);

  const ticks = [];
  for (let i = 0; i < finished.length; i++) {
    const g = finished[i];
    const wd = g.x1 - g.x0 + 1, ht = g.bot - g.top + 1;
    if (wd >= 2 && wd <= 6 && ht >= 8 && ht <= 34) {
      ticks.push({ x0: g.x0, x1: g.x1, cx: (g.x0 + g.x1) / 2, top: g.top, bot: g.bot, h: ht });
    }
  }
  return ticks;
}

/* 一行里亮像素的占比，用于判断刻度上方是不是干净的暗底 */
function dkRowBrightRatio(gray, w, y, x1, x2, thr) {
  if (y < 0) return 1;
  let c = 0, n = 0;
  for (let x = Math.max(0, x1); x <= Math.min(w - 1, x2); x++) { n++; if (gray[y * w + x] > thr) c++; }
  return n ? c / n : 1;
}

/* 在给定刻度集合里找"等距 + 共享基线"的连续段 */
function dkFindRuns(ticks, w) {
  const out = [];
  const sorted = ticks.slice().sort((a, b) => a.bot - b.bot);
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].bot - sorted[i].bot <= 2) j++;
    const cluster = sorted.slice(i, j + 1).sort((a, b) => a.cx - b.cx);
    i = j + 1;
    if (cluster.length < 4) continue;

    let a = 0;
    while (a < cluster.length - 3) {
      let b = a;
      const gaps = [];
      while (b + 1 < cluster.length) {
        const g = cluster[b + 1].cx - cluster[b].cx;
        if (g < 10 || g > w * 0.45) break;
        if (!gaps.length) { gaps.push(g); b++; continue; }
        const med = dkMedian(gaps);
        if (Math.abs(g - med) <= Math.max(2, med * 0.14)) { gaps.push(g); b++; }
        else break;
      }
      if (b > a && b - a + 1 >= 4) {
        const run = cluster.slice(a, b + 1);
        const x1 = run[0].cx, x2 = run[run.length - 1].cx;
        const med = dkMedian(gaps);
        const dev = Math.max.apply(null, gaps) - Math.min.apply(null, gaps);
        if (x2 - x1 >= w * 0.05 && dev <= Math.max(3, med * 0.18)) {
          out.push({
            x1: x1, x2: x2, px: x2 - x1,
            y: (Math.min.apply(null, run.map(t => t.top)) + run[0].bot) / 2,
            top: Math.min.apply(null, run.map(t => t.top)),
            bot: run[0].bot,
            n: run.length, gap: (x2 - x1) / (run.length - 1), kind: 'tick'
          });
        }
      }
      a = Math.max(a + 1, b);
    }
  }
  return out;
}

/* 实线式标尺：一条细长水平实心条 */
function dkSolidBars(gray, w, h, bands, brightLimit, darkLimit) {
  const out = [];
  const search = bands.length ? bands : [[Math.floor(h * 0.35), h - 1]];
  for (let bi = 0; bi < search.length; bi++) {
    const b0 = search[bi][0], b1 = search[bi][1];
    for (let y = b0; y <= b1; y++) {
      const off = y * w;
      for (let mode = 0; mode < 2; mode++) {
        const isBright = mode === 0;
        let x = 0;
        while (x < w) {
          const ok = (v) => isBright ? v >= brightLimit : v <= darkLimit;
          if (!ok(gray[off + x])) { x++; continue; }
          let x2 = x;
          while (x2 + 1 < w && ok(gray[off + x2 + 1])) x2++;
          const len = x2 - x + 1;
          if (len >= w * 0.06 && len <= w * 0.72) {
            const cx = (x + x2) >> 1;
            let up = y, dn = y;
            while (up > 0 && ok(gray[(up - 1) * w + cx])) up--;
            while (dn < h - 1 && ok(gray[(dn + 1) * w + cx])) dn++;
            if (dn - up + 1 <= 14) {
              // 上下两侧应为暗底，否则多半是图内的亮带而不是标尺
              var upR = dkRowBrightRatio(gray, w, up - 3, x, x2, 90);
              var dnR = dkRowBrightRatio(gray, w, dn + 3, x, x2, 90);
              if (upR < 0.35 && dnR < 0.35) {
                // 用实心条的左右边界标定，覆盖 100 列的标尺长度应为 100 px。
                out.push({ x1: x, x2: x2 + 1, y: y, top: up, bot: dn, px: len, n: 0, gap: 0, kind: 'solid', score: len * 0.85 });
              }
            }
          }
          x = x2 + 1;
        }
      }
    }
  }
  return out;
}

function detectScaleBars(gray, w, h, opt) {
  opt = opt || {};
  const brightLimit = opt.brightLimit === undefined ? 150 : opt.brightLimit;
  const darkLimit = opt.darkLimit === undefined ? 60 : opt.darkLimit;

  const bands = dkDarkBands(gray, w, h, opt.darkThr, opt.darkFrac);

  // 优先在暗带内找刻度：暗带之外常有整片亮图内容，会与刻度粘连成块
  let ticks = [];
  if (bands.length) {
    for (let i = 0; i < bands.length; i++) {
      ticks = ticks.concat(dkColumnTicks(gray, w, h, brightLimit, bands[i][0], bands[i][1]));
    }
  }
  if (!ticks.length) ticks = dkColumnTicks(gray, w, h, brightLimit, 0, h - 1);

  let cands = dkFindRuns(ticks, w);

  // 打分：长、刻度多、上方是干净暗底 → 可信度高
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const ratio = dkRowBrightRatio(gray, w, c.top - 3, c.x1, c.x2, 90);
    c.score = c.px * (c.n >= 6 ? 1.15 : 1) * (1.35 - ratio);
  }

  if (!cands.length) {
    cands = dkSolidBars(gray, w, h, bands, brightLimit, darkLimit);
  }

  cands.sort((a, b) => b.score - a.score);
  const kept = [];
  for (let i = 0; i < cands.length && kept.length < 3; i++) {
    const c = cands[i];
    let dup = false;
    for (let k = 0; k < kept.length; k++) {
      const o = kept[k];
      const ovl = Math.max(0, Math.min(c.x2, o.x2) - Math.max(c.x1, o.x1));
      const minLen = Math.min(c.x2 - c.x1, o.x2 - o.x1);
      if (minLen > 0 && ovl / minLen > 0.55 && Math.abs(c.y - o.y) < 20) { dup = true; break; }
    }
    if (!dup) kept.push(c);
  }
  return kept;
}

if (typeof module === 'object') module.exports = { detectScaleBars: detectScaleBars };
