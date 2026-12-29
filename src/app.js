/* 图片比例尺量测工具。所有标尺和量测对象都使用图像像素坐标。 */
(function () {
  'use strict';

  var U2UM = { nm: 1e-3, 'μm': 1, um: 1, mm: 1e3, cm: 1e4 };
  var MIN_SCALE = 0.05, MAX_SCALE = 32;

  var PRESETS = [
    { n: '红', h: '#c0392b' },
    { n: '白', h: '#ffffff' },
    { n: '黑', h: '#101010' },
    { n: '黄', h: '#f2c744' },
    { n: '青', h: '#2fb8bd' },
    { n: '蓝', h: '#2f6fe0' }
  ];

  var NEED = { distance: 2, parallel: 3, twoline: 4, circle: 3, circle2: 2 };
  var TYPE_NAME = {
    distance: '两点间', parallel: '平行线间距', twoline: '两线间',
    circle: '圆直径', circle2: '圆直径'
  };

  var ST = {
    img: null, tiffBuf: null, ifds: null, page: 0, anonymous: false,
    scale: 1, ox: 0, oy: 0, vw: 0, vh: 0,
    tool: 'pan',
    calCands: [], pendingBar: null, cal: null,
    objs: [], seq: 0, sel: null,
    draft: null, hover: null, snapPt: null,
    panning: null, drag: null,
    space: false,
    dispUnit: 'auto', decimals: 'auto',
    style: { mode: 'auto', color: '#c0392b', autoColor: '#c0392b', fontPct: 2.2, lw: 2.1 },
    tone: null,
    showAnn: true,
    paraExt: true,
    outFmt: 'auto',
    srcHandle: null,   // 当前图片的 FileSystemFileHandle（有它才能定位原目录）
    hovLabel: null, hovHandle: null, hovObj: null,
    lastMx: 0, lastMy: 0, cur: '',
    undoStack: [], redoStack: []
  };

  function $(id) { return document.getElementById(id); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }

  var stage, base, ov, ctxB, ctxO, fileInput;
  var loadId = 0, loading = false;

  /* ================= 坐标 ================= */
  function toImg(sx, sy) { return { x: (sx - ST.ox) / ST.scale, y: (sy - ST.oy) / ST.scale }; }
  function toScr(x, y) { return { x: x * ST.scale + ST.ox, y: y * ST.scale + ST.oy }; }

  /* ================= 颜色 ================= */
  function lumOf(hex) {
    var r = parseInt(hex.slice(1, 3), 16) / 255;
    var g = parseInt(hex.slice(3, 5), 16) / 255;
    var b = parseInt(hex.slice(5, 7), 16) / 255;
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }
  function normHex(v) {
    v = String(v || '').trim();
    if (!/^#?[0-9a-fA-F]{3}$/.test(v) && !/^#?[0-9a-fA-F]{6}$/.test(v)) return null;
    if (v[0] !== '#') v = '#' + v;
    if (v.length === 4) v = '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
    return v.toLowerCase();
  }
  function activeColor() {
    return ST.style.mode === 'auto' ? ST.style.autoColor : ST.style.color;
  }
  function colorOf(o) { return (o && o.color) || activeColor(); }
  function haloFor(hex) {
    return lumOf(hex) > 0.62 ? 'rgba(0,0,0,0.9)' : 'rgba(255,255,255,0.95)';
  }

  /* 依据图片主色调给一个候选色：偏暗给白，偏亮给黑，中性给红 */
  function analyzeTone() {
    ST.tone = { mean: 128, suggest: '#c0392b', reason: '中性灰底' };
    if (!ST.img) return;
    var c = ST.img.canvas, w = c.width, h = c.height;
    var s = Math.min(1, 200 / Math.max(w, h));
    var tw = Math.max(1, Math.round(w * s)), th = Math.max(1, Math.round(h * s));
    var tmp = document.createElement('canvas');
    tmp.width = tw; tmp.height = th;
    var tc = tmp.getContext('2d');
    tc.drawImage(c, 0, 0, tw, th);
    var d = tc.getImageData(0, 0, tw, th).data;
    var sum = 0, n = 0;
    var yMax = Math.floor(th * 0.86);      // 排除底部参数条
    var x0 = Math.floor(tw * 0.06), x1 = Math.ceil(tw * 0.94);
    for (var y = Math.floor(th * 0.04); y < yMax; y++) {
      for (var x = x0; x < x1; x++) {
        var i = (y * tw + x) * 4;
        sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
        n++;
      }
    }
    var mean = n ? sum / n : 128;
    var sg, rs;
    if (mean < 85) { sg = '#ffffff'; rs = '图像偏暗'; }
    else if (mean > 170) { sg = '#101010'; rs = '图像偏亮'; }
    else { sg = '#c0392b'; rs = '中性灰底'; }
    ST.tone = { mean: Math.round(mean), suggest: sg, reason: rs };
    if (ST.style.mode === 'auto') ST.style.autoColor = sg;
  }

  /* ================= 载图 ================= */
  function canvasFromRGBA(rgba, w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var cx = c.getContext('2d');
    var im = cx.createImageData(w, h);
    im.data.set(rgba);
    cx.putImageData(im, 0, 0);
    return c;
  }

  function rat(v) {
    if (v == null) return 1;
    if (Array.isArray(v)) return v[1] ? v[0] / v[1] : (v[0] || 1);
    return typeof v === 'number' ? v : 1;
  }

  function setImage(canvas, name, meta) {
    meta = meta || {};
    var m = /(\.[a-z0-9]+)$/i.exec(name || '');
    ST.img = {
      canvas: canvas, w: canvas.width, h: canvas.height, name: name,
      ext: m ? m[1].slice(1).toLowerCase() : '',
      bps: meta.bps || 8,
      comp: meta.comp == null ? 1 : meta.comp,
      res: meta.res || { x: 1, y: 1, unit: 1 },
      raw16: meta.raw16 || null
    };
    ST.cal = null; ST.pendingBar = null; ST.calCands = [];
    ST.objs = []; ST.draft = null; ST.seq = 0; ST.sel = null;
    ST.tool = 'pan'; ST.hover = null; ST.snapPt = null;
    ST.drag = null; ST.panning = null; ST.space = false;
    ST.hovLabel = null; ST.hovHandle = null; ST.hovObj = null;
    ST.undoStack = []; ST.redoStack = [];
    fitToWindow();
    detectBars();
    analyzeTone();
    paintUI();
    drawAll();
    refreshCursor();
  }

  // 解码器可能将缺失的数据补零。解码前先核对当前页的组织方式和每个数据块。
  function checkTiffPage(buf, ifd) {
    var w = ifd.t256 && ifd.t256[0], h = ifd.t257 && ifd.t257[0];
    var comp = ifd.t259 ? ifd.t259[0] : 1;
    if (comp === 32946) { ifd.t259 = [8]; comp = 8; }
    if (![1, 3, 4, 5, 6, 7, 8, 32773].includes(comp)) throw new Error('不支持此 TIFF 压缩方式');
    var bits = ifd.t258 || [1];
    var channels = ifd.t277 ? ifd.t277[0] : 1;
    if (!(w > 0 && h > 0) || !Number.isSafeInteger(w * h) || channels !== bits.length ||
        bits.some(function (b) { return b !== bits[0] || b < 1 || b > 16; }) ||
        (ifd.t284 && ifd.t284[0] !== 1)) throw new Error('不支持此 TIFF 像素布局');
    var tiled = !!ifd.t322;
    var offsets = tiled ? ifd.t324 : ifd.t273;
    var counts = tiled ? ifd.t325 : ifd.t279;
    var bw = tiled ? ifd.t322[0] : w;
    var bh = tiled ? ifd.t323[0] : Math.min(h, ifd.t278 ? ifd.t278[0] : h);
    var n = Math.ceil(w / bw) * Math.ceil(h / bh);
    if (!(bw > 0 && bh > 0) || !offsets || offsets.length !== n || !counts || counts.length !== n) {
      throw new Error('TIFF 图像块信息不完整');
    }
    var stride = Math.ceil(bw * bits[0] * channels / 8);
    for (var i = 0; i < n; i++) {
      var rows = tiled ? bh : Math.min(bh, h - i * bh);
      if (!(offsets[i] >= 8 && counts[i] > 0 && offsets[i] + counts[i] <= buf.byteLength) ||
          (comp === 1 && counts[i] < rows * stride)) throw new Error('TIFF 像素数据不完整');
    }
    // 避免把“本条带延伸至图像末尾”的大整数直接用于逐行循环。
    if (!tiled) ifd.t278 = [bh];
  }

  function loadTiffPage(buf, ifds, page) {
    if (!Number.isInteger(page) || page < 0 || page >= ifds.length) throw new Error('页码无效');
    var ifd = Object.assign({}, ifds[page]);
    checkTiffPage(buf, ifd);
    UTIF.decodeImage(buf, ifd);
    var w = ifd.width, h = ifd.height;
    if (!w || !h || !ifd.data) throw new Error('图像页缺少有效像素');
    var rgba;
    var bps = ifd.t258 ? ifd.t258[0] : 1;
    var flip = ifd.t262 && ifd.t262[0] === 0 && bps === 16;
    // 16bit 单通道：留一份原始样本，导出时按原图位深写回
    var raw16 = null;
    var noc = ifd.t277 ? ifd.t277[0] : 1;
    if (bps === 16 && noc === 1) {
      if (ifd.data.byteLength < w*h*2 || (ifd.t339 && ifd.t339[0] !== 1) ||
          !ifd.t262 || ![0, 1].includes(ifd.t262[0])) throw new Error('不支持此 16 位灰度格式');
      var dv = new DataView(ifd.data.buffer, ifd.data.byteOffset, ifd.data.byteLength);
      var cnt = w * h;
      raw16 = new Uint16Array(cnt);
      rgba = new Uint8ClampedArray(cnt * 4);
      for (var q = 0; q < cnt; q++) {
        var v = dv.getUint16(q * 2, true);
        raw16[q] = flip ? (65535 - v) : v;
        rgba[4*q] = rgba[4*q+1] = rgba[4*q+2] = raw16[q] >>> 8;
        rgba[4*q+3] = 255;
      }
    } else {
      rgba = UTIF.toRGBA8(ifd);
    }
    return {
      canvas: canvasFromRGBA(rgba, w, h), w: w, h: h,
      meta: {
        bps: bps, comp: ifd.t259 ? ifd.t259[0] : 1, raw16: raw16,
        res: { x: rat(ifd.t282), y: rat(ifd.t283), unit: ifd.t296 ? ifd.t296[0] : 1 }
      }
    };
  }

  // 在选择或拖入时就分配序号，迟到的文件句柄和解码结果都不能覆盖新图。
  function beginLoad() {
    loading = true;
    $('pageSel').disabled = $('btnCsv').disabled = $('btnExport').disabled = true;
    return ++loadId;
  }
  function finishLoad(id) {
    if (id !== loadId) return;
    loading = false;
    $('pageSel').disabled = !ST.ifds || ST.ifds.length < 2;
    paintOut();
    $('btnCsv').disabled = !ST.cal || !ST.objs.length;
  }
  async function decodeBitmap(file) {
    var source, url;
    try {
      try { source = await createImageBitmap(file); }
      catch (_) {
        source = new Image();
        url = URL.createObjectURL(file);
        source.src = url;
        await source.decode();
      }
      var canvas = document.createElement('canvas');
      canvas.width = source.naturalWidth || source.width;
      canvas.height = source.naturalHeight || source.height;
      if (!canvas.width || !canvas.height) throw new Error('图片尺寸无效');
      canvas.getContext('2d').drawImage(source, 0, 0);
      return { canvas: canvas };
    } finally {
      if (source && source.close) source.close();
      if (url) URL.revokeObjectURL(url);
    }
  }
  async function loadFile(file, handle, id) {
    if (id === undefined) id = beginLoad();
    if (id !== loadId) return false;
    var name = file.name || 'pasted.png';
    var isTif = /\.tiff?$/i.test(name) || /tiff?/i.test(file.type);
    var buf = null, ifds = null, frame;
    try {
      if (isTif) {
        buf = await file.arrayBuffer();
        if (id !== loadId) return false;
        var head = new DataView(buf).getUint32(0);
        if (head !== 0x49492a00 && head !== 0x4d4d002a) throw new Error('无效 TIFF');
        ifds = UTIF.decode(buf);
        if (!ifds.length) throw new Error('没有可解析的图像页');
        frame = loadTiffPage(buf, ifds, 0);
      } else frame = await decodeBitmap(file);
      if (id !== loadId) return false;
      // 解码成功后一次性切换来源。普通图片绝不沿用 TIFF 的缓存或选项。
      var sel = $('pageSel');
      sel.replaceChildren();
      if (ifds && ifds.length > 1) {
        ifds.forEach(function (_, i) { sel.add(new Option('第 ' + (i + 1) + ' 页', String(i))); });
      }
      sel.style.display = sel.options.length ? '' : 'none';
      ST.tiffBuf = buf; ST.ifds = ifds; ST.page = 0;
      ST.srcHandle = handle || null;
      setImage(frame.canvas, name, frame.meta);
      toast('已载入 ' + ST.img.w + ' × ' + ST.img.h + (ifds && ifds.length > 1 ? ' · ' + ifds.length + ' 页' : ''));
      return true;
    } catch (e) {
      if (id === loadId) toast('无法打开这张图片，请检查格式或文件是否完整');
      return false;
    } finally { finishLoad(id); }
  }

  /* ================= 标尺检测 ================= */
  function detectBars() {
    ST.calCands = [];
    if (!ST.img) return;
    var c = ST.img.canvas, w = c.width, h = c.height;
    var k = 1, MAXD = 2000;
    if (Math.max(w, h) > MAXD) k = MAXD / Math.max(w, h);
    var sw = Math.max(1, Math.round(w * k)), sh = Math.max(1, Math.round(h * k));
    var tmp = document.createElement('canvas');
    tmp.width = sw; tmp.height = sh;
    var tc = tmp.getContext('2d');
    tc.drawImage(c, 0, 0, sw, sh);
    var d = tc.getImageData(0, 0, sw, sh).data;
    var gray = new Uint8Array(sw * sh);
    for (var i = 0, j = 0; i < d.length; i += 4, j++) {
      gray[j] = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0;
    }
    var res = detectScaleBars(gray, sw, sh);
    var inv = 1 / k;
    for (var n = 0; n < res.length; n++) {
      var b = res[n];
      ST.calCands.push({
        x1: b.x1 * inv, x2: b.x2 * inv, y: b.y * inv,
        px: b.px * inv, n: b.n, gap: b.gap * inv, kind: b.kind
      });
    }
  }

  /* ================= 视图 ================= */
  function fitToWindow() {
    if (!ST.img) return;
    var pad = 24;
    var s = Math.min((ST.vw - pad * 2) / ST.img.w, (ST.vh - pad * 2) / ST.img.h);
    ST.scale = clamp(s, MIN_SCALE, MAX_SCALE);
    ST.ox = (ST.vw - ST.img.w * ST.scale) / 2;
    ST.oy = (ST.vh - ST.img.h * ST.scale) / 2;
  }
  function zoomAt(sx, sy, factor) {
    if (!ST.img) return;
    var p = toImg(sx, sy);
    ST.scale = clamp(ST.scale * factor, MIN_SCALE, MAX_SCALE);
    ST.ox = sx - p.x * ST.scale;
    ST.oy = sy - p.y * ST.scale;
    drawAll();
  }
  function resize() {
    if (!stage) return;
    var r = stage.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    ST.vw = r.width; ST.vh = r.height;
    [base, ov].forEach(function (c) {
      c.width = Math.round(r.width * dpr);
      c.height = Math.round(r.height * dpr);
      c.style.width = r.width + 'px';
      c.style.height = r.height + 'px';
    });
    ctxB.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctxO.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawAll();
  }

  /* ================= 数值 ================= */
  function umPerPx() {
    if (!ST.cal) return null;
    return ST.cal.value * U2UM[ST.cal.unit] / ST.cal.px;
  }
  function fmtLen(um) {
    if (um === null || um === undefined || isNaN(um)) return { v: null, unit: '', text: '—' };
    var unit = ST.dispUnit;
    if (unit === 'auto') {
      if (Math.abs(um) < 1) unit = 'nm';
      else if (Math.abs(um) >= 1000) unit = 'mm';
      else unit = 'μm';
    }
    var v = um / U2UM[unit];
    var d = ST.decimals === 'auto' ? (Math.abs(v) < 10 ? 2 : 1) : parseInt(ST.decimals, 10);
    return { v: v, unit: unit, text: v.toFixed(d) + ' ' + unit };
  }
  function pxToUm(px) { var k = umPerPx(); return k === null ? null : px * k; }

  /* ================= 几何 ================= */
  function footOf(p, a, b) {
    var dx = b[0] - a[0], dy = b[1] - a[1];
    var L2 = dx * dx + dy * dy;
    if (L2 < 1e-9) return [a[0], a[1]];
    var t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2;
    return [a[0] + t * dx, a[1] + t * dy];
  }
  function perpDist(p, a, b) {
    var f = footOf(p, a, b);
    return { d: dist(p, f), foot: f };
  }
  function lineAngle(a, b, c, d) {
    var a1 = Math.atan2(b[1] - a[1], b[0] - a[0]);
    var a2 = Math.atan2(d[1] - c[1], d[0] - c[0]);
    var t = (Math.abs(a1 - a2) * 180 / Math.PI) % 180;
    return Math.min(t, 180 - t);
  }
  function circumcircle(p1, p2, p3) {
    var ax = p1[0], ay = p1[1], bx = p2[0], by = p2[1], cx = p3[0], cy = p3[1];
    var d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    if (Math.abs(d) < 1e-6) return null;
    var a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
    var ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
    var uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
    return { c: [ux, uy], r: Math.hypot(ax - ux, ay - uy) };
  }

  /* 平行线几何：延长量由三个量测点的位置决定
     ① 延长后必须把三个点都包进范围（第三点的投影可能落在基准线段之外）
     ② 再各向外多留一小段：跨度的 12%，下限 2.2% 图高 */
  function parallelGeomOf(p) {
    var dx = p[1][0] - p[0][0], dy = p[1][1] - p[0][1];
    var L = Math.hypot(dx, dy) || 1;
    var ux = dx / L, uy = dy / L;
    var t0 = (p[0][0] - p[2][0]) * ux + (p[0][1] - p[2][1]) * uy;
    var t1 = (p[1][0] - p[2][0]) * ux + (p[1][1] - p[2][1]) * uy;
    var s3 = (p[2][0] - p[0][0]) * ux + (p[2][1] - p[0][1]) * uy;
    var sLo = Math.min(0, L, s3), sHi = Math.max(0, L, s3);
    var span = sHi - sLo;
    var margin = Math.max(span * 0.12, (ST.img ? ST.img.h : 800) * 0.022);
    return {
      L: L, ux: ux, uy: uy, s3: s3, span: span, margin: margin,
      q0: [p[2][0] + ux * t0, p[2][1] + uy * t0],
      q1: [p[2][0] + ux * t1, p[2][1] + uy * t1],
      extL: -sLo + margin,
      extR: (sHi - L) + margin
    };
  }

  /* ================= 对象求值 ================= */
  function objGeom(o) {
    var p = o.pts;
    if (o.type === 'distance') return { d: dist(p[0], p[1]) };
    if (o.type === 'parallel') {
      var pr = perpDist(p[2], p[0], p[1]);
      return { d: pr.d, foot: pr.foot };
    }
    if (o.type === 'twoline') {
      var mid = [(p[2][0] + p[3][0]) / 2, (p[2][1] + p[3][1]) / 2];
      var pr2 = perpDist(mid, p[0], p[1]);
      var d1 = perpDist(p[0], p[2], p[3]).d, d2 = perpDist(p[1], p[2], p[3]).d;
      return { d: pr2.d, foot: pr2.foot, mid: mid, ang: lineAngle(p[0], p[1], p[2], p[3]), gap2: Math.min(d1, d2) };
    }
    if (o.type === 'circle') {
      var cc = circumcircle(p[0], p[1], p[2]);
      if (!cc) return { d: null };
      return { c: cc.c, r: cc.r, d: cc.r * 2 };
    }
    if (o.type === 'circle2') {
      var dd = dist(p[0], p[1]);
      return { c: [(p[0][0] + p[1][0]) / 2, (p[0][1] + p[1][1]) / 2], r: dd / 2, d: dd };
    }
    return { d: null };
  }

  function objText(o) {
    var g = objGeom(o);
    if (g.d === null) return '—';
    var f = fmtLen(pxToUm(g.d));
    if (o.type === 'twoline') return f.text + '  ∠' + g.ang.toFixed(1) + '°';
    if (o.type === 'circle' || o.type === 'circle2') return 'Ø ' + f.text;
    return f.text;
  }

  function labelAnchorOf(o) {
    var g = objGeom(o), p = o.pts;
    if (o.type === 'distance') return [(p[0][0] + p[1][0]) / 2, (p[0][1] + p[1][1]) / 2];
    if (o.type === 'parallel' && g.foot) return [(g.foot[0] + p[2][0]) / 2, (g.foot[1] + p[2][1]) / 2];
    if (o.type === 'twoline' && g.foot) return [(g.foot[0] + g.mid[0]) / 2, (g.foot[1] + g.mid[1]) / 2];
    if (g.c) return [g.c[0], g.c[1] - g.r];
    return p[0];
  }

  function labelNormalOf(o) {
    var p = o.pts;
    var v;
    if (o.type === 'distance') v = [p[1][0] - p[0][0], p[1][1] - p[0][1]];
    else if (o.type === 'parallel') v = [p[1][0] - p[0][0], p[1][1] - p[0][1]];
    else if (o.type === 'twoline') v = [p[1][0] - p[0][0], p[1][1] - p[0][1]];
    else v = [1, 0];
    var L = Math.hypot(v[0], v[1]) || 1;
    var nx = -v[1] / L, ny = v[0] / L;
    if (o.type === 'parallel' || o.type === 'twoline') { nx = v[0] / L; ny = v[1] / L; }
    if (o.type === 'circle' || o.type === 'circle2') { nx = 0; ny = -1; }
    if (ny > 0) { nx = -nx; ny = -ny; }
    return [nx, ny];
  }

  function objLabelPoint(P, o) {
    var a = labelAnchorOf(o);
    if (o.labelOff) return [a[0] + o.labelOff[0], a[1] + o.labelOff[1]];
    var n = labelNormalOf(o);
    var off = P.fpx * 1.2 / P.sc;
    return [a[0] + n[0] * off, a[1] + n[1] * off];
  }

  /* ================= 绘制 ================= */
  function painter(ctx, sc, ox, oy, isScreen) {
    var fpx = ST.img.h * ST.style.fontPct / 100 * sc;
    return {
      ctx: ctx, sc: sc, ox: ox, oy: oy,
      fpx: isScreen ? Math.max(11, fpx) : fpx,
      lw: Math.max(isScreen ? 1.1 : 1, ST.style.lw * sc),
      tk: Math.max(isScreen ? 3.5 : 2, ST.img.h * 0.008 * sc),
      isScreen: !!isScreen
    };
  }
  function sx(P, x) { return x * P.sc + P.ox; }
  function sy(P, y) { return y * P.sc + P.oy; }

  function text(P, str, ix, iy, color) {
    var ctx = P.ctx;
    ctx.font = '600 ' + P.fpx.toFixed(1) + 'px "Microsoft YaHei","PingFang SC",sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round'; ctx.miterLimit = 2;
    ctx.lineWidth = Math.max(2, P.fpx * 0.21);
    ctx.strokeStyle = haloFor(color);
    ctx.strokeText(str, sx(P, ix), sy(P, iy));
    ctx.fillStyle = color;
    ctx.fillText(str, sx(P, ix), sy(P, iy));
  }

  function seg(P, a, b, color, dashed, ticks) {
    var ctx = P.ctx;
    var x1 = sx(P, a[0]), y1 = sy(P, a[1]), x2 = sx(P, b[0]), y2 = sy(P, b[1]);
    ctx.save();
    ctx.strokeStyle = color; ctx.lineWidth = P.lw; ctx.lineCap = 'round';
    if (dashed) ctx.setLineDash([6, 4]);
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    ctx.setLineDash([]);
    if (ticks) {
      var dx = x2 - x1, dy = y2 - y1;
      var len = Math.hypot(dx, dy) || 1;
      var nx = -dy / len, ny = dx / len;
      var t = P.tk;
      ctx.beginPath();
      ctx.moveTo(x1 - nx * t, y1 - ny * t); ctx.lineTo(x1 + nx * t, y1 + ny * t);
      ctx.moveTo(x2 - nx * t, y2 - ny * t); ctx.lineTo(x2 + nx * t, y2 + ny * t);
      ctx.stroke();
    }
    ctx.restore();
  }

  function dot(P, p, color) {
    var ctx = P.ctx;
    ctx.beginPath();
    ctx.arc(sx(P, p[0]), sy(P, p[1]), Math.max(2.6, P.fpx * 0.14), 0, Math.PI * 2);
    ctx.fillStyle = color; ctx.fill();
  }

  /* 线段两端各接一段虚线，表示「这是一条线，不是一段」
     虚线裁到图像范围内：保证屏幕所见与导出 PNG 一致 */
  function extendDashed(P, a, b, ux, uy, eL, eR, color) {
    if (!(eL > 0) && !(eR > 0)) return;
    var ctx = P.ctx;
    ctx.save();
    if (ST.img) {
      ctx.beginPath();
      ctx.rect(sx(P, 0), sy(P, 0), ST.img.w * P.sc, ST.img.h * P.sc);
      ctx.clip();
    }
    if (eL > 0) seg(P, [a[0] - ux * eL, a[1] - uy * eL], a, color, true, false);
    if (eR > 0) seg(P, b, [b[0] + ux * eR, b[1] + uy * eR], color, true, false);
    ctx.restore();
  }

  function paintObj(P, o) {
    var color = colorOf(o), g = objGeom(o), p = o.pts;
    var ctx = P.ctx;
    if (o.type === 'distance') {
      seg(P, p[0], p[1], color, false, true);
    } else if (o.type === 'parallel') {
      var q = parallelGeomOf(p);
      seg(P, p[0], p[1], color, false, true);
      seg(P, q.q0, q.q1, color, false, true);
      if (ST.paraExt) {
        extendDashed(P, p[0], p[1], q.ux, q.uy, q.extL, q.extR, color);
        extendDashed(P, q.q0, q.q1, q.ux, q.uy, q.extL, q.extR, color);
      }
      seg(P, g.foot, p[2], color, false, true);
      dot(P, g.foot, color);
    } else if (o.type === 'twoline') {
      seg(P, p[0], p[1], color, false, true);
      seg(P, p[2], p[3], color, false, true);
      seg(P, g.foot, g.mid, color, false, true);
      dot(P, g.foot, color);
    } else if (o.type === 'circle' || o.type === 'circle2') {
      if (!g.c) return;
      ctx.save();
      ctx.strokeStyle = color; ctx.lineWidth = P.lw;
      ctx.beginPath();
      ctx.arc(sx(P, g.c[0]), sy(P, g.c[1]), g.r * P.sc, 0, Math.PI * 2);
      ctx.stroke();
      var dir = o.type === 'circle2'
        ? [p[1][0] - p[0][0], p[1][1] - p[0][1]]
        : [p[0][0] - g.c[0], p[0][1] - g.c[1]];
      var dl = Math.hypot(dir[0], dir[1]) || 1;
      var u2 = [dir[0] / dl, dir[1] / dl];
      seg(P, [g.c[0] - u2[0] * g.r, g.c[1] - u2[1] * g.r],
        [g.c[0] + u2[0] * g.r, g.c[1] + u2[1] * g.r], color, true, true);
      dot(P, g.c, color);
      ctx.restore();
    }
    var lp = objLabelPoint(P, o);
    text(P, objText(o), lp[0], lp[1], color);
  }

  function drawBase() {
    ctxB.clearRect(0, 0, ST.vw, ST.vh);
    if (!ST.img) return;
    ctxB.imageSmoothingEnabled = ST.scale < 1;
    ctxB.drawImage(ST.img.canvas, ST.ox, ST.oy, ST.img.w * ST.scale, ST.img.h * ST.scale);
  }

  function drawDraft(P) {
    var d = ST.draft, hv = ST.hover;
    if (!d) return;
    var color = activeColor();
    if (!hv) {
      // 没有光标位置时（例如刚撤销回来），至少把已落点画出来
      for (var i = 0; i + 1 < d.pts.length; i++) seg(P, d.pts[i], d.pts[i + 1], color, true, true);
      for (var j = 0; j < d.pts.length; j++) dot(P, d.pts[j], color);
      return;
    }
    var p = d.pts;
    if (ST.tool === 'distance') {
      seg(P, p[0], [hv.x, hv.y], color, true, true);
    } else if (ST.tool === 'parallel') {
      if (p.length === 1) {
        seg(P, p[0], [hv.x, hv.y], color, true, true);
      } else {
        seg(P, p[0], p[1], color, false, true);
        var gq = parallelGeomOf([p[0], p[1], [hv.x, hv.y]]);
        var eL = ST.paraExt ? gq.extL : 0, eR = ST.paraExt ? gq.extR : 0;
        if (ST.paraExt) extendDashed(P, p[0], p[1], gq.ux, gq.uy, gq.extL, gq.extR, color);
        var pr = perpDist([hv.x, hv.y], p[0], p[1]);
        // 待定平行线：从延长线左端画到右端（虚线贯穿），落定后中段转实线
        seg(P, [gq.q0[0] - gq.ux * eL, gq.q0[1] - gq.uy * eL],
          [gq.q1[0] + gq.ux * eR, gq.q1[1] + gq.uy * eR], color, true, false);
        seg(P, pr.foot, [hv.x, hv.y], color, true, true);
        var f = fmtLen(pxToUm(pr.d));
        text(P, f.text,
          (pr.foot[0] + hv.x) / 2 + gq.ux * P.fpx * 1.15 / P.sc,
          (pr.foot[1] + hv.y) / 2 + gq.uy * P.fpx * 1.15 / P.sc, color);
      }
    } else if (ST.tool === 'twoline') {
      /* 两线间要 4 个点：0-1 是线 1，2-3 是线 2。
         第 3 点落下时第 4 点还不存在，直接读 p[3] 会抛错并让整帧画不出来。 */
      if (p.length === 1) {
        seg(P, p[0], [hv.x, hv.y], color, true, true);
      } else if (p.length === 2) {
        // 线 1 已定，线 2 还没起点：只给落点标记
        seg(P, p[0], p[1], color, false, true);
        dot(P, [hv.x, hv.y], color);
      } else {
        // 线 1 已定 + 线 2 起点已定 → 以光标作线 2 终点，实时预览垂距与夹角
        seg(P, p[0], p[1], color, false, true);
        seg(P, p[2], [hv.x, hv.y], color, true, true);
        var mid2 = [(p[2][0] + hv.x) / 2, (p[2][1] + hv.y) / 2];
        var pr2 = perpDist(mid2, p[0], p[1]);
        seg(P, pr2.foot, mid2, color, true, true);
        var f2 = fmtLen(pxToUm(pr2.d));
        var ang = lineAngle(p[0], p[1], p[2], [hv.x, hv.y]);
        text(P, f2.text + '  ∠' + ang.toFixed(1) + '°',
          (pr2.foot[0] + mid2[0]) / 2, (pr2.foot[1] + mid2[1]) / 2 - P.fpx * 1.2 / P.sc, color);
      }

    } else if (ST.tool === 'circle') {
      if (p.length === 1) seg(P, p[0], [hv.x, hv.y], color, true, false);
      else {
        seg(P, p[0], p[1], color, true, false);
        seg(P, p[1], [hv.x, hv.y], color, true, false);
        var cc = circumcircle(p[0], p[1], [hv.x, hv.y]);
        if (cc) {
          P.ctx.save();
          P.ctx.strokeStyle = color; P.ctx.lineWidth = P.lw; P.ctx.setLineDash([6, 4]);
          P.ctx.beginPath();
          P.ctx.arc(sx(P, cc.c[0]), sy(P, cc.c[1]), cc.r * P.sc, 0, Math.PI * 2);
          P.ctx.stroke();
          P.ctx.restore();
          var f3 = fmtLen(pxToUm(cc.r * 2));
          text(P, 'Ø ' + f3.text, cc.c[0], cc.c[1] - cc.r - P.fpx * 1.2 / P.sc, color);
        }
      }
    } else if (ST.tool === 'circle2') {
      seg(P, p[0], [hv.x, hv.y], color, true, true);
      var f4 = fmtLen(pxToUm(dist(p[0], [hv.x, hv.y])));
      text(P, 'Ø ' + f4.text, (p[0][0] + hv.x) / 2, (p[0][1] + hv.y) / 2 - P.fpx * 1.2 / P.sc, color);
    }
  }

  function calBar(P, bar, color, dashed, handlesOn) {
    seg(P, [bar.x1, bar.y1], [bar.x2, bar.y2], color, dashed, true);
    if (handlesOn) {
      [[bar.x1, bar.y1], [bar.x2, bar.y2]].forEach(function (p) {
        var s = toScr(p[0], p[1]);
        P.ctx.beginPath(); P.ctx.arc(s.x, s.y, 5, 0, Math.PI * 2);
        P.ctx.fillStyle = '#fff'; P.ctx.fill();
        P.ctx.lineWidth = 2; P.ctx.strokeStyle = color; P.ctx.stroke();
      });
    }
  }

  function handles(P, o) {
    o.pts.forEach(function (p) {
      var s = toScr(p[0], p[1]);
      P.ctx.beginPath();
      P.ctx.rect(s.x - 4, s.y - 4, 8, 8);
      P.ctx.fillStyle = '#fff'; P.ctx.fill();
      P.ctx.lineWidth = 1.6;
      P.ctx.strokeStyle = colorOf(o);
      P.ctx.stroke();
    });
  }

  /* 标签悬停：虚线圆角框，明确「这个文字可以拖」 */
  function drawLabelHover(P, o) {
    var b = labelBox(P, o);
    var ctx = P.ctx, rr = 5;
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = 'rgba(230,126,34,0.95)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(b.x + rr, b.y);
    ctx.arcTo(b.x + b.w, b.y, b.x + b.w, b.y + b.h, rr);
    ctx.arcTo(b.x + b.w, b.y + b.h, b.x, b.y + b.h, rr);
    ctx.arcTo(b.x, b.y + b.h, b.x, b.y, rr);
    ctx.arcTo(b.x, b.y, b.x + b.w, b.y, rr);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  function drawOverlay() {
    ctxO.clearRect(0, 0, ST.vw, ST.vh);
    if (!ST.img) return;
    var P = painter(ctxO, ST.scale, ST.ox, ST.oy, true);

    if (!ST.cal && !ST.pendingBar && ST.calCands.length) {
      for (var i = 0; i < ST.calCands.length; i++) {
        var c = ST.calCands[i];
        seg(P, [c.x1, c.y], [c.x2, c.y], 'rgba(230,126,34,0.95)', true, true);
        var m = toScr((c.x1 + c.x2) / 2, c.y);
        ctxO.beginPath(); ctxO.arc(m.x, m.y - 22, 11, 0, Math.PI * 2);
        ctxO.fillStyle = '#e67e22'; ctxO.fill();
        ctxO.fillStyle = '#fff';
        ctxO.font = '700 12px "Microsoft YaHei",sans-serif';
        ctxO.textAlign = 'center'; ctxO.textBaseline = 'middle';
        ctxO.fillText(String(i + 1), m.x, m.y - 21);
      }
    }

    if (ST.cal) calBar(P, ST.cal, 'rgba(47,85,151,0.95)', false, ST.tool === 'calibrate');
    else if (ST.pendingBar) calBar(P, ST.pendingBar, 'rgba(230,126,34,0.95)', false, true);

    if (ST.showAnn) {
      for (var k = 0; k < ST.objs.length; k++) {
        paintObj(P, ST.objs[k]);
        if (ST.sel === ST.objs[k].id) handles(P, ST.objs[k]);
      }
      // 悬停高亮：告诉用户「这里可以拖」
      if (ST.hovLabel) {
        var ho = getObj(ST.hovLabel);
        if (ho) drawLabelHover(P, ho);
      }
      if (ST.hovHandle && ST.hovHandle.o && ST.objs.indexOf(ST.hovHandle.o) >= 0 &&
        ST.hovHandle.o.pts[ST.hovHandle.idx]) {
        var hp = toScr(ST.hovHandle.o.pts[ST.hovHandle.idx][0], ST.hovHandle.o.pts[ST.hovHandle.idx][1]);
        ctxO.save();
        ctxO.beginPath(); ctxO.arc(hp.x, hp.y, 10, 0, Math.PI * 2);
        ctxO.strokeStyle = 'rgba(230,126,34,0.95)';
        ctxO.lineWidth = 2; ctxO.stroke();
        ctxO.restore();
      }
    }

    drawDraft(P);

    if (ST.snapPt && ST.draft) {
      var sp = toScr(ST.snapPt.x, ST.snapPt.y);
      ctxO.beginPath(); ctxO.arc(sp.x, sp.y, 5, 0, Math.PI * 2);
      ctxO.strokeStyle = '#e67e22'; ctxO.lineWidth = 2; ctxO.stroke();
    }

    if (!ST.cal && !ST.pendingBar && !ST.calCands.length && !ST.draft) {
      ctxO.save();
      ctxO.fillStyle = 'rgba(0,0,0,0.5)';
      ctxO.fillRect(ST.vw / 2 - 160, 16, 320, 32);
      ctxO.fillStyle = '#fff';
      ctxO.font = '13px "Microsoft YaHei",sans-serif';
      ctxO.textAlign = 'center'; ctxO.textBaseline = 'middle';
      ctxO.fillText('未找到标尺，请点「手动框选」画两点', ST.vw / 2, 32);
      ctxO.restore();
    }
    paintHint();
  }

  function drawAll() { drawBase(); drawOverlay(); updateStatus(); }

  /* ================= 状态栏 / 提示 ================= */
  function updateStatus() {
    if (ST.img) {
      $('stSize').textContent = ST.img.w + ' × ' + ST.img.h + ' px';
      $('stZoom').textContent = Math.round(ST.scale * 100) + '%';
      $('stCoord').textContent = ST.hover
        ? 'x ' + Math.round(ST.hover.x) + ', y ' + Math.round(ST.hover.y)
        : 'x —, y —';
    } else {
      $('stSize').textContent = '未载图';
      $('stZoom').textContent = '—';
      $('stCoord').textContent = 'x —, y —';
    }
  }

  function paintHint() {
    var h = '';
    if (!ST.img) h = '拖入图片，或点「打开图片」';
    else if (!ST.cal) h = ST.calCands.length ? '点画布上的橙色候选框，或手动框选标尺' : '自动未找到标尺，请手动框选两点';
    else if (ST.tool === 'pan') h = '滚轮缩放，空格或中键拖动；拖文字可移位，拖端点可改长度';
    else if (ST.tool === 'calibrate') h = '点两点重设标尺';
    else if (ST.tool === 'distance') h = '点两点量长度 · 右键退回上一步 · Esc 取消';
    else if (ST.tool === 'parallel') h = '点两点定基准线，第三点落定平行线（间距）· 右键退回上一步';
    else if (ST.tool === 'twoline') h = '点四次：先定线 1 的两点，再定线 2 的两点 · 右键退回上一步';
    else if (ST.tool === 'circle') h = '点圆周上三点定圆 · 点错右键退回，前两点保留';
    else if (ST.tool === 'circle2') h = '点直径两端两点 · 右键退回上一步';
    $('stageHint').textContent = h;
  }

  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.remove('show'); }, 2400);
  }

  /* ================= 侧栏 ================= */
  function paintUI() {
    $('fileName').textContent = ST.img ? (ST.anonymous ? '已隐藏原文件名' : ST.img.name) : '未载入图片';

    var calibCtl = ST.cal ? 'none' : '';
    $('candList').style.display = calibCtl;
    $('autoRow').style.display = calibCtl;
    $('btnManual').style.display = calibCtl;
    $('calHint').style.display = calibCtl;
    $('btnManual').disabled = !ST.img;
    $('btnAuto').disabled = !ST.calCands.length;
    $('btnAuto').textContent = ST.calCands.length
      ? ('采用候选 1（' + ST.calCands[0].px.toFixed(1) + ' px）') : '无自动候选';

    var list = $('candList');
    list.innerHTML = '';
    for (var i = 0; i < ST.calCands.length; i++) {
      (function (idx) {
        var c = ST.calCands[idx];
        var b = document.createElement('button');
        b.className = 'cand';
        b.innerHTML = '<b>候选 ' + (idx + 1) + '</b><span>' + c.px.toFixed(1) + ' px</span>' +
          '<em>' + (c.n ? c.n + ' 刻度 · 间距 ' + c.gap.toFixed(1) + ' px' : '实线') + '</em>';
        b.onclick = function () { adoptBar({ x1: c.x1, y1: c.y, x2: c.x2, y2: c.y }); };
        list.appendChild(b);
      })(i);
    }

    if (ST.cal) {
      $('calState').textContent = '已标定';
      $('calState').className = 'badge ok';
      $('calPanel').style.display = 'none';
      $('calDone').style.display = '';
      var k = umPerPx();
      $('calResult').textContent = ST.cal.px.toFixed(1) + ' px = ' + ST.cal.value + ' ' +
        ST.cal.unit + '　→　1 px = ' + (k * 1000).toFixed(2) + ' nm';
    } else {
      $('calState').textContent = ST.pendingBar ? '待确认数值' : '未标定';
      $('calState').className = 'badge ' + (ST.pendingBar ? 'warn' : '');
      $('calPanel').style.display = ST.pendingBar ? '' : 'none';
      $('calDone').style.display = 'none';
    }

    if (ST.pendingBar) {
      var chips = $('chips');
      chips.innerHTML = '';
      valueCandidates(ST.pendingBar.px).forEach(function (v) {
        var b = document.createElement('button');
        b.className = 'chip';
        b.textContent = v + ' μm';
        b.onclick = function () {
          $('calValue').value = v; $('calUnit').value = 'μm'; previewCal();
        };
        chips.appendChild(b);
      });
      $('barLen').textContent = ST.pendingBar.px.toFixed(1) + ' px';
      previewCal();
    }

    paintTools();
    paintStyle();
    paintObjList();
    $('paraExt').checked = !!ST.paraExt;
    var hasPar = ST.tool === 'parallel';
    if (!hasPar) {
      for (var pi = 0; pi < ST.objs.length; pi++) {
        if (ST.objs[pi].type === 'parallel') { hasPar = true; break; }
      }
    }
    $('paraExtRow').style.display = hasPar ? '' : 'none';
    paintOut();
  }

  function paintTools() {
    ['pan', 'calibrate', 'distance', 'parallel', 'twoline', 'circle', 'circle2'].forEach(function (t) {
      var b = $('tool-' + t);
      if (!b) return;
      b.classList.toggle('active', ST.tool === t);
      b.disabled = (t === 'pan') ? !ST.img : (t === 'calibrate' ? !ST.img : !ST.cal);
    });
    var hide = $('tool-hide');
    hide.classList.toggle('active', !ST.showAnn);
    hide.textContent = ST.showAnn ? '隐藏标注' : '显示标注';
  }

  function paintStyle() {
    var box = $('swatches');
    box.innerHTML = '';
    var auto = document.createElement('button');
    auto.className = 'sw auto' + (ST.style.mode === 'auto' ? ' on' : '');
    auto.title = ST.tone ? ('自动：' + ST.tone.reason + ' → ' + ST.tone.suggest) : '自动';
    auto.innerHTML = '<i style="background:' + ST.style.autoColor + '"></i><u>自动</u>';
    auto.onclick = function () { ST.style.mode = 'auto'; paintStyle(); drawAll(); };
    box.appendChild(auto);

    PRESETS.forEach(function (p) {
      var b = document.createElement('button');
      b.className = 'sw' + (ST.style.mode === 'fixed' && ST.style.color === p.h ? ' on' : '');
      b.title = p.n + ' ' + p.h;
      b.style.background = p.h;
      b.onclick = function () {
        ST.style.mode = 'fixed'; ST.style.color = p.h;
        paintStyle(); drawAll();
      };
      box.appendChild(b);
    });

    $('colorPick').value = activeColor();
    $('colorHex').value = activeColor();
    $('toneHint').textContent = ST.tone
      ? ('图像平均亮度 ' + ST.tone.mean + ' · ' + ST.tone.reason + ' → 建议'
        + (ST.tone.suggest === '#ffffff' ? '白色' : ST.tone.suggest === '#101010' ? '黑色' : '红色'))
      : '载图后自动给出候选色';

    $('lwRange').value = ST.style.lw;
    $('lwVal').textContent = Number(ST.style.lw).toFixed(1) + ' px';
    $('fsRange').value = ST.style.fontPct;
    $('fsVal').textContent = ST.style.fontPct.toFixed(1) + ' % · '
      + Math.round(ST.img ? ST.img.h * ST.style.fontPct / 100 : 0) + ' px';

    var selBox = $('selColorRow');
    var so = ST.sel ? getObj(ST.sel) : null;
    if (so) {
      selBox.style.display = '';
      $('selColorName').textContent = '#' + objIndex(so.id) + ' ' + TYPE_NAME[so.type];
      var sb = $('selSwatches');
      sb.innerHTML = '';
      var f = document.createElement('button');
      f.className = 'sw auto' + (!so.color ? ' on' : '');
      f.innerHTML = '<u>跟随全局</u>';
      f.onclick = function () { pushUndo(); so.color = null; paintStyle(); drawAll(); paintObjList(); };
      sb.appendChild(f);
      PRESETS.forEach(function (p) {
        var b = document.createElement('button');
        b.className = 'sw' + (so.color === p.h ? ' on' : '');
        b.style.background = p.h;
        b.title = p.n;
        b.onclick = function () { pushUndo(); so.color = p.h; paintStyle(); drawAll(); paintObjList(); };
        sb.appendChild(b);
      });
    } else selBox.style.display = 'none';
  }

  function getObj(id) {
    for (var i = 0; i < ST.objs.length; i++) if (ST.objs[i].id === id) return ST.objs[i];
    return null;
  }
  function objIndex(id) {
    for (var i = 0; i < ST.objs.length; i++) if (ST.objs[i].id === id) return i + 1;
    return 0;
  }

  function previewCal() {
    var v = parseFloat($('calValue').value), u = $('calUnit').value;
    var px = ST.pendingBar ? ST.pendingBar.px : 0;
    if (!(px >= 8)) { $('calPreview').textContent = '请将标尺两端拉开至至少 8 px'; return; }
    if (!(v > 0) || !isFinite(v)) { $('calPreview').textContent = '请输入标尺对应的实际长度'; return; }
    $('calPreview').textContent = px.toFixed(1) + ' px = ' + v + ' ' + u +
      '　→　1 px = ' + (v * U2UM[u] / px * 1000).toFixed(2) + ' nm';
  }

  function valueCandidates(px) {
    var pref = [10, 5, 20, 50, 2, 100, 1, 200, 0.5, 500, 0.2, 0.1], out = [];
    for (var i = 0; i < pref.length; i++) {
      var r = px / pref[i];
      if (r >= 3 && r <= 200) out.push(pref[i]);
      if (out.length >= 4) break;
    }
    return out;
  }

  function adoptBar(bar) {
    ST.pendingBar = { x1: bar.x1, y1: bar.y1, x2: bar.x2, y2: bar.y2 };
    ST.pendingBar.px = dist([bar.x1, bar.y1], [bar.x2, bar.y2]);
    ST.tool = 'calibrate'; ST.draft = null;
    $('calValue').value = '';
    paintUI(); drawAll();
    $('calValue').focus();
  }

  function confirmCal() {
    var v = parseFloat($('calValue').value);
    if (!(v > 0) || !isFinite(v)) { toast('请填写有效的标尺长度'); return; }
    if (!ST.pendingBar) { toast('请先定位标尺'); return; }
    if (!(ST.pendingBar.px >= 8)) { toast('标尺两点太近，请重新选择'); return; }
    ST.cal = {
      x1: ST.pendingBar.x1, y1: ST.pendingBar.y1,
      x2: ST.pendingBar.x2, y2: ST.pendingBar.y2,
      px: ST.pendingBar.px, value: v, unit: $('calUnit').value
    };
    ST.pendingBar = null; ST.calCands = [];
    ST.tool = 'distance';
    paintUI(); drawAll();
    toast('标定完成，可以开始量测');
  }

  function paintObjList() {
    var box = $('objList');
    box.innerHTML = '';
    $('objCount').textContent = ST.objs.length;
    $('btnCsv').disabled = loading || !ST.cal || !ST.objs.length;
    if (!ST.objs.length) {
      box.innerHTML = '<div class="empty">还没有量测。标定完成后选一种工具，在图上点击即可。</div>';
      return;
    }
    ST.objs.forEach(function (o, i) {
      var row = document.createElement('div');
      row.className = 'obj' + (ST.sel === o.id ? ' sel' : '');
      row.innerHTML = '<span class="oi">' + (i + 1) + '</span>' +
        '<i class="dotc" style="background:' + colorOf(o) + '"></i>' +
        '<span class="ot">' + TYPE_NAME[o.type] + '</span>' +
        '<span class="ov">' + objText(o) + '</span>' +
        '<button class="odel" title="删除">×</button>';
      row.onclick = function (e) {
        if (e.target.classList.contains('odel')) return;
        ST.sel = o.id; paintUI(); drawAll();
      };
      row.querySelector('.odel').onclick = function () {
        pushUndo();
        ST.objs = ST.objs.filter(function (x) { return x.id !== o.id; });
        ST.sel = null; paintUI(); drawAll();
      };
      box.appendChild(row);
    });
  }

  /* ================= 撤销 ================= */
  /* 快照里带上草稿点位：撤销已提交的图元时，能回到「差最后一点」的状态 */
  function snapshot() {
    return JSON.stringify({
      objs: ST.objs, seq: ST.seq,
      draft: ST.draft && ST.draft.pts ? ST.draft.pts : null
    });
  }
  function pushUndo() {
    ST.undoStack.push(snapshot());
    if (ST.undoStack.length > 60) ST.undoStack.shift();
    ST.redoStack = [];
  }
  function restore(s) {
    var d = JSON.parse(s);
    ST.objs = d.objs; ST.seq = d.seq;
    ST.draft = (d.draft && d.draft.length) ? { pts: d.draft } : null;
    ST.snapPt = null;
    if (ST.sel && !getObj(ST.sel)) ST.sel = null;
    paintUI(); drawAll();
  }
  function undo() {
    if (!ST.undoStack.length) { toast('没有可撤销的操作'); return; }
    ST.redoStack.push(snapshot());
    restore(ST.undoStack.pop());
    if (ST.draft && ST.draft.pts.length) {
      toast('已撤销这一步，前 ' + ST.draft.pts.length + ' 个点保留');
    }
  }
  function redo() {
    if (!ST.redoStack.length) { toast('没有可重做的操作'); return; }
    ST.undoStack.push(snapshot());
    restore(ST.redoStack.pop());
  }

  /* 右键 / 撤销按钮：草稿态退回上一个点，否则回退一次提交 */
  function undoStep() {
    if (ST.draft && ST.draft.pts && ST.draft.pts.length) {
      ST.draft.pts.pop();
      if (!ST.draft.pts.length) ST.draft = null;
      ST.snapPt = null;
      ST.hovLabel = null; ST.hovHandle = null;
      toast(ST.draft ? ('已退回上一个点（剩 ' + ST.draft.pts.length + ' 个点）') : '已取消本次量测');
      drawAll();
      return;
    }
    undo();
  }

  /* 拖动类操作：按下时先记快照，第一次真正移动时才入栈，避免空撤销 */
  function beginDrag(spec) {
    spec.snap = snapshot();
    spec.dirty = false;
    ST.drag = spec;
  }
  function markDragDirty() {
    var d = ST.drag;
    if (!d || d.dirty) return;
    d.dirty = true;
    if (d.snap) {
      ST.undoStack.push(d.snap);
      if (ST.undoStack.length > 60) ST.undoStack.shift();
      ST.redoStack = [];
      d.snap = null;
    }
  }

  /* ================= 命中测试 ================= */
  function segHit(p, a, b, tol) {
    var dx = b[0] - a[0], dy = b[1] - a[1];
    var L2 = dx * dx + dy * dy;
    if (L2 < 1e-9) return dist(p, a) <= tol;
    var t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2;
    if (t < 0 || t > 1) return Math.min(dist(p, a), dist(p, b)) <= tol;
    var f = [a[0] + t * dx, a[1] + t * dy];
    return dist(p, f) <= tol;
  }

  function objHit(o, p, tol) {
    var g = objGeom(o), q = o.pts;
    if (o.type === 'distance') return segHit(p, q[0], q[1], tol);
    if (o.type === 'parallel') {
      var ln = parallelGeomOf(q);
      var eL = ST.paraExt ? ln.extL : 0, eR = ST.paraExt ? ln.extR : 0;
      var a0 = [q[0][0] - ln.ux * eL, q[0][1] - ln.uy * eL];
      var a1 = [q[1][0] + ln.ux * eR, q[1][1] + ln.uy * eR];
      var b0 = [ln.q0[0] - ln.ux * eL, ln.q0[1] - ln.uy * eL];
      var b1 = [ln.q1[0] + ln.ux * eR, ln.q1[1] + ln.uy * eR];
      return segHit(p, a0, a1, tol) || segHit(p, b0, b1, tol) || segHit(p, g.foot, q[2], tol);
    }
    if (o.type === 'twoline') {
      return segHit(p, q[0], q[1], tol) || segHit(p, q[2], q[3], tol) || segHit(p, g.foot, g.mid, tol);
    }
    if (g.c) return Math.abs(dist(p, g.c) - g.r) <= tol || dist(p, g.c) <= tol;
    return false;
  }

  function hitObjAll(p, tol) {
    for (var i = ST.objs.length - 1; i >= 0; i--) {
      if (objHit(ST.objs[i], p, tol)) return ST.objs[i];
    }
    return null;
  }

  function hitHandleOf(o, p, tol) {
    for (var i = 0; i < o.pts.length; i++) {
      if (dist(p, o.pts[i]) <= tol) return i;
    }
    return -1;
  }

  function snapPoint(ix, iy) {
    var tol = 9 / ST.scale, best = null, bd = tol;
    var cands = [];
    if (ST.cal) cands.push([ST.cal.x1, ST.cal.y1], [ST.cal.x2, ST.cal.y2]);
    if (ST.pendingBar) cands.push([ST.pendingBar.x1, ST.pendingBar.y1], [ST.pendingBar.x2, ST.pendingBar.y2]);
    for (var i = 0; i < ST.objs.length; i++) {
      for (var k = 0; k < ST.objs[i].pts.length; k++) cands.push(ST.objs[i].pts[k]);
    }
    for (var j = 0; j < cands.length; j++) {
      var d = Math.hypot(cands[j][0] - ix, cands[j][1] - iy);
      if (d < bd) { bd = d; best = cands[j]; }
    }
    return best;
  }

  /* 标签在屏幕上的矩形（用于悬停判定与高亮框） */
  function labelBox(P, o) {
    var lp = objLabelPoint(P, o);
    var str = objText(o);
    var ctx = P.ctx;
    ctx.save();
    ctx.font = '600 ' + P.fpx.toFixed(1) + 'px "Microsoft YaHei","PingFang SC",sans-serif';
    var w = ctx.measureText(str).width;
    ctx.restore();
    var x = sx(P, lp[0]), y = sy(P, lp[1]);
    return {
      x: x - w / 2 - 5, y: y - P.fpx * 0.62, w: w + 10, h: P.fpx * 1.24,
      ix: lp[0], iy: lp[1], cx: x, cy: y
    };
  }

  function hitLabelAll(p, extra) {
    var P = painter(ctxO, ST.scale, ST.ox, ST.oy, true);
    var s = toScr(p[0], p[1]);
    for (var i = ST.objs.length - 1; i >= 0; i--) {
      var b = labelBox(P, ST.objs[i]);
      if (s.x >= b.x - extra && s.x <= b.x + b.w + extra &&
        s.y >= b.y - extra && s.y <= b.y + b.h + extra) return ST.objs[i];
    }
    return null;
  }

  /* 端点命中：选中对象的端点任何工具下都能抓；其他对象的端点只在平移工具下抓
     （量测工具里保留“起手就能吸附到已有点”的便利，避免抢点） */
  function hitHandleAny(p, tol, all) {
    var so = ST.sel ? getObj(ST.sel) : null;
    if (so) {
      var i0 = hitHandleOf(so, p, tol);
      if (i0 >= 0) return { o: so, idx: i0 };
    }
    if (!all) return null;
    for (var k = ST.objs.length - 1; k >= 0; k--) {
      var o = ST.objs[k];
      if (so && o.id === so.id) continue;
      var j = hitHandleOf(o, p, tol);
      if (j >= 0) return { o: o, idx: j };
    }
    return null;
  }

  /* 悬停探测 + 光标。画标记=十字，可拖动=抓手，可整体移动=move */
  function refreshCursor() {
    if (!ov) return;
    var c = 'default';
    if (!ST.img) {
      c = 'default';
      ST.hovLabel = null; ST.hovHandle = null; ST.hovObj = null;
    } else if (ST.panning || ST.drag) {
      c = 'grabbing';
    } else {
      var ip = toImg(ST.lastMx, ST.lastMy);
      var hh = null, hl = null, ho = null;
      if (ST.showAnn && !ST.draft) {
        hh = hitHandleAny([ip.x, ip.y], 10 / ST.scale, ST.tool === 'pan');
        if (!hh) hl = hitLabelAll([ip.x, ip.y], 2);
        if (!hh && !hl && ST.tool === 'pan') ho = hitObjAll([ip.x, ip.y], 8 / ST.scale);
      }
      ST.hovHandle = hh;
      ST.hovLabel = hl ? hl.id : null;
      ST.hovObj = ho ? ho.id : null;
      if (hh || hl) c = 'grab';
      else if (ho) c = 'move';
      else if (ST.space) c = 'grab';
      else if (ST.tool === 'pan') c = 'default';
      else c = 'crosshair';
    }
    if (ST.cur !== c) { ov.style.cursor = c; ST.cur = c; }
  }

  /* 取屏幕某点周围的着墨像素数，供自检判断「图形/延长线是否画出来了」 */
  function inkBox(ix, iy, rad) {
    rad = rad || 7;
    var s = toScr(ix, iy);
    var dpr = window.devicePixelRatio || 1;
    var x = Math.round((s.x - rad) * dpr), y = Math.round((s.y - rad) * dpr);
    var w = Math.round(rad * 2 * dpr), h = Math.round(rad * 2 * dpr);
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (w <= 0 || h <= 0) return -1;
    if (x + w > ctxO.canvas.width) w = ctxO.canvas.width - x;
    if (y + h > ctxO.canvas.height) h = ctxO.canvas.height - y;
    if (w <= 0 || h <= 0) return -1;
    var d = ctxO.getImageData(x, y, w, h).data, n = 0;
    for (var i = 3; i < d.length; i += 4) if (d[i] > 8) n++;
    return n;
  }

  /* ================= 交互 ================= */
  function onDown(e) {
    if (!ST.img) return;
    var r = ov.getBoundingClientRect();
    var mx = e.clientX - r.left, my = e.clientY - r.top;

    // 右键：撤销一步（草稿态退回上一个点）
    if (e.button === 2) {
      e.preventDefault();
      undoStep();
      return;
    }

    if (e.button === 1 || ST.space) {
      ST.panning = { x: mx, y: my, ox: ST.ox, oy: ST.oy };
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;

    var ip = toImg(mx, my);
    var tol = 8 / ST.scale;

    // 1) 标尺端点
    if (ST.tool === 'calibrate' || ST.pendingBar) {
      var bar = ST.cal || ST.pendingBar;
      if (bar) {
        if (dist([ip.x, ip.y], [bar.x1, bar.y1]) <= tol) { ST.drag = { kind: 'calcp', end: 1 }; return; }
        if (dist([ip.x, ip.y], [bar.x2, bar.y2]) <= tol) { ST.drag = { kind: 'calcp', end: 2 }; return; }
      }
    }

    // 2) 端点 / 标签：任何工具下都能直接抓（不必先选中）；草稿进行中让位给落点
    if (ST.showAnn && !ST.draft) {
      var hh = hitHandleAny([ip.x, ip.y], 10 / ST.scale, ST.tool === 'pan');
      if (hh) {
        if (ST.sel !== hh.o.id) { ST.sel = hh.o.id; paintUI(); }
        beginDrag({ kind: 'pt', o: hh.o, idx: hh.idx });
        drawAll();
        return;
      }
      var lo = hitLabelAll([ip.x, ip.y], 2);
      if (lo) {
        if (ST.sel !== lo.id) { ST.sel = lo.id; paintUI(); }
        beginDrag({ kind: 'label', o: lo });
        drawAll();
        return;
      }
    }

    // 3) 自动候选框
    if (!ST.cal && !ST.pendingBar && ST.calCands.length) {
      for (var i = 0; i < ST.calCands.length; i++) {
        var c = ST.calCands[i];
        var a = toScr(Math.min(c.x1, c.x2), c.y), b = toScr(Math.max(c.x1, c.x2), c.y);
        if (mx >= a.x - 12 && mx <= b.x + 12 && my >= a.y - 28 && my <= a.y + 12) {
          adoptBar({ x1: c.x1, y1: c.y, x2: c.x2, y2: c.y });
          return;
        }
      }
    }

    // 4) 平移工具：点选对象并可整体拖动
    if (ST.tool === 'pan') {
      var hit = ST.showAnn ? hitObjAll([ip.x, ip.y], tol) : null;
      ST.sel = hit ? hit.id : null;
      if (hit) {
        beginDrag({ kind: 'move', o: hit, start: [ip.x, ip.y], orig: JSON.parse(JSON.stringify(hit.pts)) });
      }
      paintUI(); drawAll();
      return;
    }

    // 5) 标尺手动两点
    if (ST.tool === 'calibrate') {
      if (!ST.draft) ST.draft = { pts: [[ip.x, ip.y]] };
      else {
        var bb = { x1: ST.draft.pts[0][0], y1: ST.draft.pts[0][1], x2: ip.x, y2: ip.y };
        ST.draft = null;
        if (dist([bb.x1, bb.y1], [bb.x2, bb.y2]) < 8) { toast('两点太近，请重新框选'); drawAll(); return; }
        adoptBar(bb);
      }
      drawAll();
      return;
    }

    // 6) 量测
    var need = NEED[ST.tool];
    if (!need) return;
    if (!ST.cal) { toast('请先完成标尺标定'); return; }

    if (ST.draft && ST.draft.pts.length >= 1) {
      var sn = snapPoint(ip.x, ip.y);
      if (sn) { ip.x = sn[0]; ip.y = sn[1]; }
    }
    if (!ST.draft) ST.draft = { pts: [[ip.x, ip.y]] };
    else {
      ST.draft.pts.push([ip.x, ip.y]);
      if (ST.draft.pts.length >= need) {
        var pts = ST.draft.pts.slice();
        if (ST.tool === 'circle' && !circumcircle(pts[0], pts[1], pts[2])) {
          toast('三点共线或重合，无法定圆，请重新点第 3 点');
          ST.draft.pts = pts.slice(0, 2);
          drawAll(); return;
        }
        // 把草稿回退到「差最后一点」再入栈：撤销这一步时前几次点击仍在
        ST.draft.pts = pts.slice(0, need - 1);
        pushUndo();
        var o = { id: 'm' + (++ST.seq), type: ST.tool, pts: pts, labelOff: null, color: null };
        ST.objs.push(o);
        ST.sel = o.id;
        ST.draft = null;
        paintUI();
      }
    }
    drawAll();
  }

  function onMove(e) {
    var r = ov.getBoundingClientRect();
    var mx = e.clientX - r.left, my = e.clientY - r.top;
    ST.lastMx = mx; ST.lastMy = my;
    var ip = ST.img ? toImg(mx, my) : null;
    ST.hover = ip;

    if (ST.panning) {
      ST.ox = ST.panning.ox + (mx - ST.panning.x);
      ST.oy = ST.panning.oy + (my - ST.panning.y);
      drawAll(); refreshCursor(); return;
    }
    if (ST.drag) {
      var d = ST.drag;
      if (ip && d.kind !== 'calcp') markDragDirty();
      if (d.kind === 'calcp') {
        var bar = ST.cal || ST.pendingBar;
        if (bar) {
          if (d.end === 1) { bar.x1 = ip.x; bar.y1 = ip.y; }
          else { bar.x2 = ip.x; bar.y2 = ip.y; }
          if (ST.pendingBar) {
            ST.pendingBar.px = dist([bar.x1, bar.y1], [bar.x2, bar.y2]);
            $('barLen').textContent = ST.pendingBar.px.toFixed(1) + ' px';
            previewCal();
          }
        }
      } else if (d.kind === 'pt') {
        d.o.pts[d.idx] = [ip.x, ip.y];
      } else if (d.kind === 'move') {
        var dx = ip.x - d.start[0], dy = ip.y - d.start[1];
        d.o.pts = d.orig.map(function (p) { return [p[0] + dx, p[1] + dy]; });
      } else if (d.kind === 'label') {
        var a = labelAnchorOf(d.o);
        d.o.labelOff = [ip.x - a[0], ip.y - a[1]];
      }
      drawAll(); refreshCursor(); return;
    }

    if (ST.draft && ip) {
      var sn = snapPoint(ip.x, ip.y);
      ST.snapPt = sn ? { x: sn[0], y: sn[1] } : null;
    } else ST.snapPt = null;

    updateStatus();
    refreshCursor();
    drawOverlay();
  }

  function onUp() {
    ST.panning = null;
    if (ST.drag) {
      var k = ST.drag.kind;
      ST.drag = null;
      if (k === 'calcp') { if (ST.pendingBar) paintUI(); }
      else paintObjList();
      drawAll();
    }
    refreshCursor();
  }

  /* ================= 导出 ================= */
  function baseName() {
    if (ST.anonymous || !ST.img) return 'image';
    var stem = ST.img.name.replace(/\.[^.]+$/, '').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_');
    return Array.from(stem).slice(0, 100).join('').replace(/[ .]+$/, '') || 'image';
  }

  var OUT_NAME = { png: 'PNG', tiff: 'TIFF', jpeg: 'JPEG', bmp: 'BMP' };
  var OUT_EXT = { png: 'png', tiff: 'tif', jpeg: 'jpg', bmp: 'bmp' };
  var PAKO = (typeof pako !== 'undefined') ? pako : null;

  /* 跟随原图：tif→tif；jpg/bmp/png→png（JPEG 无图层，任何叠加都必须整幅重压，
     要保住原图像素只能落无损容器；BMP 无压缩体积离谱，同样落 PNG） */
  function autoFormat() {
    var e = (ST.img && ST.img.ext) || '';
    return (e === 'tif' || e === 'tiff') ? 'tiff' : 'png';
  }
  function outFormat() { return ST.outFmt === 'auto' ? autoFormat() : ST.outFmt; }

  /* 标注层（透明底），用于 16bit 合成与预览 */
  function renderAnnOnly() {
    var c = document.createElement('canvas');
    c.width = ST.img.w; c.height = ST.img.h;
    var P = painter(c.getContext('2d'), 1, 0, 0, false);
    if (ST.showAnn) ST.objs.forEach(function (o) { paintObj(P, o); });
    return c;
  }

  /* 原图 + 标注，1:1 像素 */
  function renderFlat() {
    var c = document.createElement('canvas');
    c.width = ST.img.w; c.height = ST.img.h;
    // alpha:false → 导出 PNG 为 RGB 三通道，不带多余 alpha（体积小、软件兼容好）
    var ctx = c.getContext('2d', { alpha: false });
    ctx.drawImage(ST.img.canvas, 0, 0);
    var P = painter(ctx, 1, 0, 0, false);
    if (ST.showAnn) ST.objs.forEach(function (o) { paintObj(P, o); });
    return c;
  }

  /* ---------- PackBits（TIFF 压缩 32773） ---------- */
  function packBits(src, stride) {
    // 每行单独开始一个编码包，行末不得跨入下一扫描行。
    var out = new Uint8Array(src.length + (src.length / stride) * Math.ceil(stride / 128) + 4);
    var o = 0, i = 0;
    while (i < src.length) {
      var n = i - i % stride + stride;
      var j = i;
      while (j + 1 < n && src[j + 1] === src[i] && j - i < 127) j++;
      var run = j - i + 1;
      if (run >= 3) {
        out[o++] = (257 - run) & 255;
        out[o++] = src[i];
        i = j + 1;
      } else {
        var start = i;
        while (i < n && i - start < 128) {
          if (i + 2 < n && src[i] === src[i + 1] && src[i + 1] === src[i + 2]) break;
          i++;
        }
        out[o++] = (i - start - 1) & 255;
        for (var k = start; k < i; k++) out[o++] = src[k];
      }
    }
    return out.subarray(0, o);
  }

  function tiffRational(v) {
    if (!v || !isFinite(v) || v <= 0) v = 1;
    if (Math.abs(v - Math.round(v)) < 1e-6) return [Math.round(v), 1];
    return [Math.round(v * 1000), 1000];
  }

  /* ---------- TIFF 写入器：位深与压缩跟随原图 ---------- */
  function tiffEncode(cv) {
    var w = cv.width, h = cv.height;
    var use16 = (ST.img.bps === 16 && !!ST.img.raw16);
    var spp = 3, bps = use16 ? 16 : 8;
    var raw = new Uint8Array(w * spp * (bps >> 3) * h);

    if (use16) {
      // 原始 16bit 灰度样本 + 标注叠加（按 alpha 混合，未标注区一字不改）
      var ann = renderAnnOnly().getContext('2d').getImageData(0, 0, w, h).data;
      var g = ST.img.raw16, k = 0;
      for (var i = 0, j = 0; i < w * h; i++, j += 4) {
        var v = g[i], a = ann[j + 3];
        var r = v, gg = v, b = v;
        if (a) {
          var t = a / 255, sc = 257;
          r = Math.round(v * (1 - t) + ann[j] * sc * t);
          gg = Math.round(v * (1 - t) + ann[j + 1] * sc * t);
          b = Math.round(v * (1 - t) + ann[j + 2] * sc * t);
        }
        raw[k++] = r & 255; raw[k++] = (r >> 8) & 255;
        raw[k++] = gg & 255; raw[k++] = (gg >> 8) & 255;
        raw[k++] = b & 255; raw[k++] = (b >> 8) & 255;
      }
    } else {
      var d = cv.getContext('2d').getImageData(0, 0, w, h).data;
      for (var q = 0, r2 = 0; q < d.length; q += 4) {
        raw[r2++] = d[q]; raw[r2++] = d[q + 1]; raw[r2++] = d[q + 2];
      }
    }

    var comp = ST.img.comp;
    if (comp !== 1 && comp !== 8 && comp !== 32773 && comp !== 32946) comp = 8;
    if (comp === 32946) comp = 8;
    var payload = raw;
    if (comp === 8) {
      if (PAKO) payload = PAKO.deflate(raw); else comp = 1;
    } else if (comp === 32773) {
      payload = packBits(raw, w * spp * (bps >> 3));
    }

    var SW = 'ScaleMeasure ' + $('version').textContent + '\0';
    var sw = new Uint8Array(SW.length);
    for (var si = 0; si < SW.length; si++) sw[si] = SW.charCodeAt(si) & 255;

    var nTags = 15;
    var off = 8 + (2 + nTags * 12 + 4);
    var offBPS = off; off += spp * 2;
    var offSF = off; off += spp * 2;
    if (off % 4) off += 4 - (off % 4);
    var offX = off; off += 8;
    var offY = off; off += 8;
    var offSW = off; off += sw.length;
    if (off % 2) off += 1;
    var offPix = off;

    var buf = new ArrayBuffer(offPix + payload.length);
    var u8 = new Uint8Array(buf), dv = new DataView(buf);
    u8[0] = 0x49; u8[1] = 0x49;
    dv.setUint16(2, 42, true);
    dv.setUint32(4, 8, true);
    dv.setUint16(8, nTags, true);

    var e = 10;
    function entry(tag, type, count, val) {
      dv.setUint16(e, tag, true);
      dv.setUint16(e + 2, type, true);
      dv.setUint32(e + 4, count, true);
      if (type === 3 && count === 1) {
        dv.setUint16(e + 8, val, true); dv.setUint16(e + 10, 0, true);
      } else dv.setUint32(e + 8, val, true);
      e += 12;
    }
    var rX = tiffRational(ST.img.res.x), rY = tiffRational(ST.img.res.y);
    entry(256, 4, 1, w);
    entry(257, 4, 1, h);
    entry(258, 3, spp, offBPS);
    entry(259, 3, 1, comp);
    entry(262, 3, 1, 2);
    entry(273, 4, 1, offPix);
    entry(277, 3, 1, 3);
    entry(278, 4, 1, h);
    entry(279, 4, 1, payload.length);
    entry(282, 5, 1, offX);
    entry(283, 5, 1, offY);
    entry(284, 3, 1, 1);
    entry(296, 3, 1, ST.img.res.unit || 1);
    entry(305, 2, sw.length, offSW);
    entry(339, 3, spp, offSF);
    dv.setUint32(e, 0, true);

    for (var t2 = 0; t2 < spp; t2++) {
      dv.setUint16(offBPS + t2 * 2, bps, true);
      dv.setUint16(offSF + t2 * 2, 1, true);
    }
    dv.setUint32(offX, rX[0], true); dv.setUint32(offX + 4, rX[1], true);
    dv.setUint32(offY, rY[0], true); dv.setUint32(offY + 4, rY[1], true);
    u8.set(sw, offSW);
    u8.set(payload, offPix);
    return new Blob([buf], { type: 'image/tiff' });
  }

  /* ---------- BMP 写入器（24bit，自底向上） ---------- */
  function bmpEncode(cv) {
    var w = cv.width, h = cv.height;
    var src = cv.getContext('2d').getImageData(0, 0, w, h).data;
    var pad = (4 - (w * 3) % 4) % 4;
    var dataSize = (w * 3 + pad) * h;
    var buf = new ArrayBuffer(54 + dataSize);
    var dv = new DataView(buf), u8 = new Uint8Array(buf);
    u8[0] = 0x42; u8[1] = 0x4D;
    dv.setUint32(2, 54 + dataSize, true);
    dv.setUint32(10, 54, true);
    dv.setUint32(14, 40, true);
    dv.setInt32(18, w, true); dv.setInt32(22, h, true);
    dv.setUint16(26, 1, true); dv.setUint16(28, 24, true);
    dv.setUint32(34, dataSize, true);
    dv.setUint32(38, 2835, true); dv.setUint32(42, 2835, true);
    for (var y = 0; y < h; y++) {
      var sRow = (h - 1 - y) * w * 4, dst = 54 + y * (w * 3 + pad);
      for (var x = 0; x < w; x++) {
        var sp = sRow + x * 4;
        u8[dst++] = src[sp + 2]; u8[dst++] = src[sp + 1]; u8[dst++] = src[sp];
      }
    }
    return new Blob([buf], { type: 'image/bmp' });
  }

  function canExportImage() {
    return !loading && !!ST.img && (!ST.showAnn || !ST.objs.length || !!ST.cal);
  }
  function exportImage() {
    if (!canExportImage()) return;
    var image = ST.img, anonymous = ST.anonymous, generation = loadId;
    var count = ST.showAnn ? ST.objs.length : 0;
    var fmt = outFormat();
    var cv = renderFlat();
    var name = baseName() + '_标注.' + OUT_EXT[fmt];
    var extra = '';
    if (fmt === 'tiff' && ST.img.bps === 16 && ST.img.raw16) extra = ' · 16bit';
    else if (fmt === 'tiff') extra = ' · 8bit';

    if (fmt === 'png' || fmt === 'jpeg') {
      cv.toBlob(function (b) {
        if (generation !== loadId || image !== ST.img || anonymous !== ST.anonymous) {
          toast('图片或导出方式已改变，请重新导出'); return;
        }
        if (!b) { toast('导出失败'); return; }
        saveBlob(b, name, fmt, '已导出 ' + OUT_NAME[fmt] + ' · ' + Math.round(b.size / 1024) + ' KB · ' +
          count + ' 项标注' + (fmt === 'jpeg' ? '（有损重压缩）' : ''));
      }, fmt === 'png' ? 'image/png' : 'image/jpeg', fmt === 'jpeg' ? 0.95 : undefined);
      return;
    }
    var blob;
    try {
      blob = fmt === 'tiff' ? tiffEncode(cv) : bmpEncode(cv);
    } catch (err) { toast('导出失败：' + err.message); return; }
    saveBlob(blob, name, fmt, '已导出 ' + OUT_NAME[fmt] + extra + ' · ' +
      Math.round(blob.size / 1024) + ' KB · ' + count + ' 项标注');
  }

  /* 顶栏按钮文案随输出格式变化 */
  function paintOut() {
    var f = outFormat();
    var b = $('btnExport');
    if (b) {
      b.disabled = !canExportImage();
      b.textContent = (ST.showAnn ? '导出标注图 · ' : '导出无标注图 · ') + OUT_NAME[f];
    }
    var sel = $('outFmt');
    if (sel) { sel.value = ST.outFmt; sel.disabled = !ST.img; }
    var t = $('stSave');
    if (t) t.textContent = saveTargetText();
  }

  function exportCSV() {
    if (loading) return;
    if (!ST.cal) { toast('请先完成标尺标定'); return; }
    if (!ST.objs.length) { toast('还没有量测数据'); return; }
    var source = ST.img ? ST.img.name : '';
    // CSV 引号本身无法阻止表格软件把文件名当作公式解析。
    if (/^[\s\u0000-\u001f]*[=+@\-＝＋＠－]|^[\t\r\n]/.test(source)) source = "'" + source;
    var rows = [ST.anonymous ? ['序号', '量测类型', '数值', '单位'] : ['序号', '文件名', '量测类型', '数值', '单位']];
    ST.objs.forEach(function (o, i) {
      var g = objGeom(o);
      var f = fmtLen(pxToUm(g.d === null ? null : g.d));
      var row = [i + 1, TYPE_NAME[o.type], f.v === null ? '' : f.text.split(' ')[0], f.unit];
      if (!ST.anonymous) row.splice(1, 0, source);
      rows.push(row);
    });
    var csv = '\ufeff' + rows.map(function (r) {
      return r.map(function (v) {
        var s = String(v);
        return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(',');
    }).join('\r\n');
    return saveBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      baseName() + '_测量清单.csv', null, '已导出 CSV（' + ST.objs.length + ' 条）');
  }

  function download(blob, name) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 800);
  }

  /* 保存对话框的 startIn 只是建议起点，用户可以改选其他目录。 */
  var ACCEPT_OF = {
    png: { 'image/png': ['.png'] },
    tiff: { 'image/tiff': ['.tif', '.tiff'] },
    jpeg: { 'image/jpeg': ['.jpg', '.jpeg'] },
    bmp: { 'image/bmp': ['.bmp'] }
  };

  function fsSaveOk() {
    return typeof window.showSaveFilePicker === 'function' && !window.__MT_NO_FSPICKER;
  }
  function saveTargetText() {
    if (!ST.img) return '—';
    if (!fsSaveOk()) return '确认后下载';
    return ST.srcHandle ? '从原图目录开始选择' : '选择保存位置';
  }

  async function saveBlob(blob, name, fmt, okMsg) {
    var image = ST.img, source = ST.srcHandle, anonymous = ST.anonymous;
    function offerDownload(reason) {
      if (ST.img !== image || ST.anonymous !== anonymous) return;
      if (!window.confirm(reason + '\n是否改用浏览器下载？文件可能进入默认下载目录。')) {
        toast('未另行下载'); return;
      }
      download(blob, name);
      toast('已请求浏览器下载，请检查下载列表');
    }
    if (window.__MT_FORCE_DOWNLOAD || !fsSaveOk()) {
      return offerDownload('当前浏览器不能指定保存位置。');
    }
    var opt = { suggestedName: name };
    if (ST.srcHandle) opt.startIn = ST.srcHandle;      // 文件句柄 → 定位到它所在目录
    if (fmt && ACCEPT_OF[fmt]) {
      opt.types = [{ description: OUT_NAME[fmt] + ' 图片', accept: ACCEPT_OF[fmt] }];
    }
    var writer;
    try {
      var h = await window.showSaveFilePicker(opt);
      if (ST.img !== image || ST.anonymous !== anonymous) { toast('图片或导出方式已改变，请重新导出'); return; }
      if (source && h.isSameEntry && await h.isSameEntry(source)) {
        toast('为保护原图，请另选文件名'); return;
      }
      writer = await h.createWritable();
      await writer.write(blob);
      await writer.close();
      if (ST.img === image && ST.anonymous === anonymous) {
        toast(okMsg + (anonymous ? '' : ' · ' + h.name));
        if (image) image.savedName = h.name;
      }
    } catch (e) {
      if (writer && writer.abort) { try { await writer.abort(); } catch (_) {} }
      if (e && e.name === 'AbortError') { toast('已取消保存'); return; }
      offerDownload('文件未能保存到所选位置。');
    }
  }

  /* 打开图片：优先文件选择器以保留句柄，不支持/被拦则退回 input */
  function pickImage() {
    if (!fsSaveOk() || !window.showOpenFilePicker) { fileInput.click(); return; }
    var id = beginLoad();
    return window.showOpenFilePicker({
      multiple: false,
      types: [{
        description: '图片',
        accept: {
          'image/jpeg': ['.jpg', '.jpeg'], 'image/png': ['.png'],
          'image/tiff': ['.tif', '.tiff'], 'image/bmp': ['.bmp']
        }
      }]
    }).then(function (hs) {
      var h = hs && hs[0];
      if (!h || id !== loadId) { finishLoad(id); return; }
      return h.getFile().then(function (f) { return loadFile(f, h, id); });
    }).catch(function (e) {
      if (id !== loadId) return;
      finishLoad(id);
      if (e && e.name === 'AbortError') return;
      fileInput.click();                                // 例如策略限制时兜底
    });
  }

  /* ================= 事件 ================= */
  function bind() {
    var about = $('aboutDialog');
    $('btnAbout').onclick = function () {
      if (!about.open) about.showModal();
    };
    $('btnCloseAbout').onclick = function () { about.close(); };
    about.addEventListener('close', function () { $('btnAbout').focus(); });
    $('anonymous').checked = ST.anonymous;
    $('anonymous').onchange = function () {
      ST.anonymous = this.checked;
      paintUI();
      toast(ST.anonymous ? '已隐藏原文件名，图中的文字和标记仍会保留' : '导出时将使用原文件名');
    };
    $('btnOpen').onclick = pickImage;
    fileInput.onchange = function () {
      if (fileInput.files && fileInput.files[0]) loadFile(fileInput.files[0]);
      fileInput.value = '';
    };
    $('pageSel').onchange = function () {
      if (loading || !ST.img || !ST.ifds || ST.ifds.length < 2 || !ST.tiffBuf) return;
      var page = this.selectedIndex;
      if (page === ST.page) return;
      try {
        var frame = loadTiffPage(ST.tiffBuf, ST.ifds, page);
        setImage(frame.canvas, ST.img.name, frame.meta);
        ST.page = page;
      } catch (e) { this.selectedIndex = ST.page; toast('切换页失败，未更换图片'); }
    };
    $('btnFit').onclick = function () { fitToWindow(); drawAll(); };
    $('btn100').onclick = function () {
      if (!ST.img) return;
      var p = toImg(ST.vw / 2, ST.vh / 2);
      ST.scale = 1;
      ST.ox = ST.vw / 2 - p.x; ST.oy = ST.vh / 2 - p.y;
      drawAll();
    };
    $('btnExport').onclick = exportImage;
    $('outFmt').onchange = function () { ST.outFmt = this.value; paintOut(); };
    $('btnCsv').onclick = exportCSV;

    ['pan', 'calibrate', 'distance', 'parallel', 'twoline', 'circle', 'circle2'].forEach(function (t) {
      $('tool-' + t).onclick = function () {
        if (t !== 'pan' && t !== 'calibrate' && !ST.cal) { toast('请先完成标尺标定'); return; }
        if (t === 'calibrate' && ST.cal) {
          // 编辑已确认标尺时回到待确认态，保留量测对象，防止端点与换算比例脱节。
          ST.pendingBar = Object.assign({}, ST.cal);
          $('calValue').value = ST.cal.value;
          $('calUnit').value = ST.cal.unit;
          ST.cal = null;
        }
        ST.tool = t; ST.draft = null; ST.snapPt = null;
        paintUI(); drawAll();
      };
    });
    $('tool-hide').onclick = function () { ST.showAnn = !ST.showAnn; paintUI(); drawAll(); };

    $('btnManual').onclick = function () {
      ST.tool = 'calibrate'; ST.draft = null; ST.pendingBar = null;
      paintUI(); drawAll();
      toast('在图上点两点，标出标尺两端');
    };
    $('btnAuto').onclick = function () {
      if (!ST.calCands.length) return;
      var c = ST.calCands[0];
      adoptBar({ x1: c.x1, y1: c.y, x2: c.x2, y2: c.y });
    };
    $('btnConfirm').onclick = confirmCal;
    $('calValue').oninput = previewCal;
    $('calUnit').onchange = previewCal;
    $('calValue').onkeydown = function (e) { if (e.key === 'Enter') confirmCal(); };
    $('btnRecal').onclick = function () {
      ST.cal = null; ST.pendingBar = null; ST.tool = 'calibrate'; ST.calCands = [];
      detectBars(); paintUI(); drawAll();
      toast('已清除标定，请重新框选标尺');
    };

    $('colorPick').oninput = function () {
      ST.style.mode = 'fixed'; ST.style.color = this.value;
      paintStyle(); drawAll();
    };
    $('colorHex').onchange = function () {
      var h = normHex(this.value);
      if (!h) { toast('色值格式不对，用 #RRGGBB'); this.value = activeColor(); return; }
      ST.style.mode = 'fixed'; ST.style.color = h;
      paintStyle(); drawAll();
    };
    $('lwRange').oninput = function () { ST.style.lw = parseFloat(this.value); paintStyle(); drawAll(); };
    $('fsRange').oninput = function () { ST.style.fontPct = parseFloat(this.value); paintStyle(); drawAll(); };
    $('dispUnit').onchange = function () { ST.dispUnit = this.value; paintObjList(); drawAll(); };
    $('decimals').onchange = function () { ST.decimals = this.value; paintObjList(); drawAll(); };
    $('btnClear').onclick = function () {
      if (!ST.objs.length) return;
      pushUndo(); ST.objs = []; ST.sel = null; paintUI(); drawAll();
    };
    $('btnUndo').onclick = undoStep;
    $('btnRedo').onclick = redo;
    $('paraExt').onchange = function () {
      ST.paraExt = this.checked;
      paintHint(); drawAll();
    };

    ov.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    ov.addEventListener('wheel', function (e) {
      e.preventDefault();
      if (!ST.img) return;
      var r = ov.getBoundingClientRect();
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0016));
    }, { passive: false });
    ov.addEventListener('dblclick', function () {
      if (!ST.img) return;
      var p = toImg(ST.vw / 2, ST.vh / 2);
      ST.scale = 1; ST.ox = ST.vw / 2 - p.x; ST.oy = ST.vh / 2 - p.y;
      drawAll();
    });
    ov.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    document.addEventListener('keydown', function (e) {
      if (about.open || (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName))) return;
      if (e.code === 'Space' && e.target && e.target.tagName === 'BUTTON') return;
      if (e.code === 'Space' && !ST.space) { ST.space = true; refreshCursor(); e.preventDefault(); }
      if (e.key === 'Escape') {
        if (ST.draft) toast('已取消本次量测（右键可只退回一个点）');
        ST.draft = null; ST.snapPt = null; drawAll();
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && ST.sel) {
        pushUndo();
        ST.objs = ST.objs.filter(function (x) { return x.id !== ST.sel; });
        ST.sel = null; paintUI(); drawAll();
        e.preventDefault();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undoStep();
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    });
    document.addEventListener('keyup', function (e) {
      if (e.code === 'Space') { ST.space = false; refreshCursor(); }
    });

    ['dragenter', 'dragover'].forEach(function (ev) {
      stage.addEventListener(ev, function (e) { e.preventDefault(); stage.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      stage.addEventListener(ev, function (e) { e.preventDefault(); stage.classList.remove('drag'); });
    });
    stage.addEventListener('drop', function (e) {
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      // 拖入时同样能拿到文件句柄 → 记下它，导出即可定位到原图所在文件夹
      var it = e.dataTransfer.items && e.dataTransfer.items[0];
      var id = beginLoad();
      if (it && it.getAsFileSystemHandle) {
        try {
          it.getAsFileSystemHandle().then(function (fh) {
            loadFile(f, fh && fh.kind === 'file' ? fh : null, id);
          }).catch(function () { loadFile(f, null, id); });
          return;
        } catch (err) { /* 落到下面的普通加载 */ }
      }
      loadFile(f, null, id);
    });
    document.addEventListener('paste', function (e) {
      if (about.open) return;
      var items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (var i = 0; i < items.length; i++) {
        if (items[i].type.indexOf('image') === 0) {
          var f = items[i].getAsFile();
          if (f) { loadFile(f); e.preventDefault(); return; }
        }
      }
    });
    window.addEventListener('resize', resize);
  }

  function init() {
    stage = $('stage'); base = $('cvBase'); ov = $('cvOv');
    ctxB = base.getContext('2d'); ctxO = ov.getContext('2d');
    fileInput = $('fileInput');
    bind(); resize(); paintUI();
    if (typeof ResizeObserver === 'function') new ResizeObserver(resize).observe(stage);
  }

  window.__MT = {
    ST: ST, fmtLen: fmtLen, pxToUm: pxToUm, umPerPx: umPerPx,
    valueCandidates: valueCandidates, activeColor: activeColor,
    objGeom: objGeom, objText: objText, analyzeTone: analyzeTone,
    colorOf: colorOf, undoStep: undoStep, inkBox: inkBox, parallelGeomOf: parallelGeomOf,
    outFormat: outFormat, autoFormat: autoFormat, tiffEncode: tiffEncode,
    bmpEncode: bmpEncode, renderFlat: renderFlat,
    saveBlob: saveBlob, saveTargetText: saveTargetText, fsSaveOk: fsSaveOk,
    loadFile: loadFile, paintUI: paintUI, exportCSV: exportCSV,
    pickImage: pickImage,
    /* 供自检定位：标签中心（视口坐标） */
    labelCenter: function (o) {
      var P = painter(ctxO, ST.scale, ST.ox, ST.oy, true);
      var b = labelBox(P, o);
      var r = ov.getBoundingClientRect();
      return { x: r.left + b.cx, y: r.top + b.cy, ix: b.ix, iy: b.iy };
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
