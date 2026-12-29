(function () {
  'use strict';

  const TIMEOUT = 5000;

  function assert(condition, detail) {
    if (!condition) throw new Error(detail);
  }

  function element(id) {
    const node = document.getElementById(id);
    assert(node, '找不到 #' + id);
    return node;
  }

  function deadline(promise, detail) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(detail)), TIMEOUT);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function delay() {
    return new Promise(resolve => setTimeout(resolve, 0));
  }

  function patch(object, key, value) {
    const original = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { configurable: true, writable: true, value });
    return function restore() {
      if (original) Object.defineProperty(object, key, original);
      else delete object[key];
    };
  }

  function grayPage(width, height, seed, xRes, yRes, unit) {
    const samples = Uint16Array.from({ length: width * height }, (_, index) => {
      return (seed + index * 733) & 0xffff;
    });
    return { width, height, samples, xRes, yRes, unit };
  }

  // Classic little-endian TIFF, one uncompressed 16-bit grayscale strip per page.
  function makeTiff(pages) {
    const tagCount = 12;
    const directorySize = 2 + 12 * tagCount + 4;
    const pageSize = page => directorySize + 16 + page.samples.byteLength;
    const buffer = new ArrayBuffer(pages.reduce((size, page) => size + pageSize(page), 8));
    const view = new DataView(buffer);
    view.setUint16(0, 0x4949, true);
    view.setUint16(2, 42, true);
    view.setUint32(4, 8, true);

    let offset = 8;
    pages.forEach((page, index) => {
      const resolutionOffset = offset + directorySize;
      const pixelsOffset = resolutionOffset + 16;
      const nextOffset = offset + pageSize(page);
      const tags = [
        [256, 4, page.width], [257, 4, page.height], [258, 3, 16],
        [259, 3, page.compression ?? 1], [262, 3, page.photo ?? 1], [273, 4, pixelsOffset], [277, 3, 1],
        [278, 4, page.height], [279, 4, page.samples.byteLength],
        [282, 5, resolutionOffset], [283, 5, resolutionOffset + 8], [296, 3, page.unit]
      ];
      view.setUint16(offset, tagCount, true);
      tags.forEach(([tag, type, value], i) => {
        const entry = offset + 2 + i * 12;
        view.setUint16(entry, tag, true);
        view.setUint16(entry + 2, type, true);
        view.setUint32(entry + 4, 1, true);
        if (type === 3) view.setUint16(entry + 8, value, true);
        else view.setUint32(entry + 8, value, true);
      });
      view.setUint32(resolutionOffset - 4, index + 1 < pages.length ? nextOffset : 0, true);
      [page.xRes, page.yRes].forEach(([numerator, denominator], i) => {
        view.setUint32(resolutionOffset + i * 8, numerator, true);
        view.setUint32(resolutionOffset + i * 8 + 4, denominator, true);
      });
      page.samples.forEach((sample, i) => view.setUint16(pixelsOffset + 2 * i, sample, true));
      offset = nextOffset;
    });

    return new File([buffer], 'regression-pages.tif', { type: 'image/tiff' });
  }

  async function makePng() {
    const canvas = document.createElement('canvas');
    canvas.width = 37;
    canvas.height = 23;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#124578';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#a13a06';
    ctx.fillRect(0, canvas.height - 1, canvas.width, 1);
    const blob = await deadline(new Promise(resolve => canvas.toBlob(resolve, 'image/png')), '合成 PNG 超时');
    assert(blob, '合成 PNG 失败');
    return blob;
  }

  function load(mt, file, handle) {
    const operation = mt.loadFile(file, handle);
    assert(operation && typeof operation.then === 'function', 'loadFile 应返回 Promise');
    return deadline(operation, '加载合成文件超时');
  }

  async function loadInvalid(mt, file, handle) {
    // Settle either a reported failure or a rejection, while still treating timeouts as failures.
    const operation = mt.loadFile(file, handle);
    assert(operation && typeof operation.then === 'function', 'loadFile 应返回 Promise');
    await deadline(operation.then(() => {}, () => {}), '打开失败后加载 Promise 尚未结束');
  }

  function assertPage(state, fixture, index, source, handle) {
    const image = state.img;
    assert(state.srcHandle === handle && image && image.name === source.name, '切页后图像名称或句柄发生变化');
    assert(state.page === index, '当前页索引应为 ' + index);
    assert(image.w === fixture.width && image.h === fixture.height, '当前页像素尺寸与原始页不符');
    assert(image.bps === 16 && image.comp === 1, '当前页未保留 16 位深度或压缩信息');
    const [xn, xd] = fixture.xRes;
    const [yn, yd] = fixture.yRes;
    assert(image.res && image.res.x === xn / xd && image.res.y === yn / yd && image.res.unit === fixture.unit,
      '当前页未保留 X/Y 分辨率或分辨率单位');
    assert(image.raw16 instanceof Uint16Array && image.raw16.length === fixture.samples.length,
      '当前页缺少完整的 16 位原始样本');
    const rgba = image.canvas.getContext('2d').getImageData(0, 0, fixture.width, fixture.height).data;
    fixture.samples.forEach((sample, i) => {
      assert(image.raw16[i] === sample, '16 位样本发生变化，索引 ' + i);
      const display = sample >>> 8;
      const pos = i * 4;
      assert(rgba[pos] === display && rgba[pos + 1] === display && rgba[pos + 2] === display && rgba[pos + 3] === 255,
        '灰度显示像素与原始页不符，索引 ' + i);
    });
  }

  function selectPage(selector, index) {
    selector.value = String(index);
    selector.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function selectVisible(selector) {
    return Boolean(selector.getClientRects().length) && getComputedStyle(selector).visibility === 'visible';
  }

  function assertSingleImage(state, selector) {
    assert(state.ifds === null && state.tiffBuf === null, 'PNG 加载后仍保留 TIFF 数据');
    assert(state.page === 0, 'PNG 加载后仍保留旧页索引');
    assert(!selectVisible(selector) && selector.options.length === 0, 'PNG 加载后页码仍显示或仍包含选项');
  }

  function setMeasurement(mt) {
    const state = mt.ST;
    state.cal = { x1: 2, y1: 16, x2: 12, y2: 16, px: 10, value: 10, unit: 'μm' };
    state.objs = [{ id: 'regression-measurement', type: 'distance', pts: [[5, 8], [8, 12]], labelOff: null, color: null }];
    state.dispUnit = 'μm';
    state.decimals = '2';
    mt.paintUI();
  }

  async function csvSourceField(blob) {
    const text = await blob.text();
    const row = text.slice(text.indexOf('\n') + 1);
    const field = /^(?:1|"1"),("(?:[^"]|"")*"|[^,\r\n]*),/.exec(row);
    assert(text.includes('文件名') && field, 'CSV 缺少表头或一条可解析的测量记录');
    assert(/,"?5\.00"?,"?μm"?\s*$/.test(row), 'CSV 未导出合成量值 5.00 μm');
    const value = field[1];
    return {
      text,
      name: value.startsWith('"') ? value.slice(1, -1).replace(/""/g, '"') : value
    };
  }

  function interceptSaving(restore) {
    const calls = { picker: [], confirm: [], download: [] };
    let pickerError = null;
    restore.push(patch(window, '__MT_FORCE_DOWNLOAD', false));
    restore.push(patch(window, '__MT_NO_FSPICKER', false));
    restore.push(patch(window, 'showSaveFilePicker', async options => {
      const call = { options, blob: null, closed: false };
      calls.picker.push(call);
      if (pickerError) throw new DOMException('合成保存异常', pickerError);
      return {
        name: options.suggestedName,
        createWritable: async () => ({
          write: async blob => { call.blob = blob; },
          close: async () => { call.closed = true; }
        })
      };
    }));
    restore.push(patch(window, 'confirm', message => {
      calls.confirm.push(String(message));
      return false;
    }));
    restore.push(patch(HTMLAnchorElement.prototype, 'click', function () {
      calls.download.push(this.download || this.href);
    }));
    restore.push(patch(window, 'open', function (target) {
      calls.download.push(target);
      return null;
    }));
    function preventAnchorNavigation(event) {
      const anchor = event.target.closest && event.target.closest('a[href]');
      if (!anchor) return;
      event.preventDefault();
      calls.download.push(anchor.download || anchor.href);
    }
    document.addEventListener('click', preventAnchorNavigation, true);
    restore.push(() => document.removeEventListener('click', preventAnchorNavigation, true));

    async function clickExport(id, error = null) {
      const before = { picker: calls.picker.length, confirm: calls.confirm.length, download: calls.download.length };
      const button = element(id);
      assert(!button.disabled, '导出按钮不可用');
      pickerError = error;
      try {
        button.click();
        // BMP and CSV issue their picker call synchronously. Allow its promise chain to settle.
        await delay();
        await delay();
        assert(calls.picker.length === before.picker + 1, '导出应调用一次保存选择器');
        const { options, blob, closed } = calls.picker[before.picker];
        assert(options && typeof options.suggestedName === 'string', '保存选择器缺少建议文件名');
        if (!error) assert(blob instanceof Blob && closed, '导出未完成 Blob 写入和关闭');
        else assert(!blob && !closed, '保存选择器失败后仍尝试写入');
        return {
          options, blob,
          confirmations: calls.confirm.length - before.confirm,
          downloads: calls.download.length - before.download
        };
      } finally {
        pickerError = null;
      }
    }

    return clickExport;
  }

  async function runChecks(check, restore) {
    const mt = window.__MT;
    assert(mt && mt.ST && typeof mt.loadFile === 'function', '应用未初始化，缺少 window.__MT.loadFile');
    const state = mt.ST;
    const selector = element('pageSel');
    const first = grayPage(9, 6, 0x1234, [150, 1], [401, 2], 2);
    const second = grayPage(11, 7, 0xabcd, [601, 2], [275, 1], 3);
    const tiff = makeTiff([first, second]);
    const tiffHandle = { kind: 'file', name: tiff.name };
    const png = await makePng();
    const ordinaryName = 'regression-image.png';
    const ordinaryStem = 'regression-image';
    const ordinary = new File([png], ordinaryName, { type: 'image/png' });
    const pngHandle = { kind: 'file', name: ordinary.name };
    const exportClick = interceptSaving(restore);

    await check('双页 TIFF 显示页码和首页数据', async () => {
      await load(mt, tiff, tiffHandle);
      assert(selectVisible(selector) && selector.options.length === 2 && selector.value === '0', '页码选择器应显示两项并选中首页');
      assert(state.ifds && state.ifds.length === 2 && state.tiffBuf instanceof ArrayBuffer, '应用未保留双页 TIFF 数据');
      assertPage(state, first, 0, tiff, tiffHandle);
      return '9 × 6，16 位原始样本及分辨率匹配';
    });

    await check('TIFF 切页保留各页元数据和像素', () => {
      selectPage(selector, 1);
      assertPage(state, second, 1, tiff, tiffHandle);
      selectPage(selector, 0);
      assertPage(state, first, 0, tiff, tiffHandle);
      selectPage(selector, 1);
      assertPage(state, second, 1, tiff, tiffHandle);
      return '往返切页后，两页的分辨率、位深、16 位原始样本和显示像素均匹配';
    });

    await check('按当前页导出 16 位 TIFF，检查逐像素值和版本', async () => {
      state.outFmt = 'tiff';
      const result = await exportClick('btnExport');
      const data = await result.blob.arrayBuffer();
      const pages = UTIF.decode(data);
      assert(pages.length === 1 && pages[0].t258.join() === '16,16,16', '应仅导出当前页为 RGB16');
      const page = pages[0];
      assert(page.t256[0] === second.width && page.t257[0] === second.height, '导出尺寸错页');
      assert(page.t282[0] === 300.5 && page.t283[0] === 275 && page.t296[0] === 3, '分辨率或单位错误');
      assert(String(page.t305).includes('ScaleMeasure ' + element('version').textContent), '软件版本不一致');
      const pixels = new DataView(data, page.t273[0]);
      second.samples.forEach((v, i) => {
        for (let c = 0; c < 3; c++) assert(pixels.getUint16(6*i + 2*c, true) === v, 'RGB16 分量有误');
      });
    });

    await check('坏 TIFF 保留当前页及句柄', async () => {
      const image = state.img;
      const { ifds, tiffBuf, page } = state;
      assert(image && image.name === tiff.name && selector.options.length === 2, '测试需要当前图为双页 TIFF');
      // Valid file signature and a single empty IFD, with no decodable image.
      const emptyIfd = new Uint8Array([73, 73, 42, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      const broken = new File([emptyIfd], 'invalid-synthetic.tif', { type: 'image/tiff' });
      await loadInvalid(mt, broken, { kind: 'file', name: broken.name });
      assert(state.img === image && state.srcHandle === tiffHandle, '坏 TIFF 替换了当前图或句柄');
      assert(state.ifds === ifds && state.tiffBuf === tiffBuf && state.page === page, '坏 TIFF 改变了当前分页状态');
      assert(selectVisible(selector) && selector.options.length === 2 && selector.value === String(page), '坏 TIFF 改变了当前页码控件');
    });

    await check('拒绝截断条带和未知压缩，保留量测、源图和当前页', async () => {
      const image = state.img;
      setMeasurement(mt);
      const annotations = state.objs;
      const raw = await makeTiff([first]).arrayBuffer();
      const truncated = new File([raw.slice(0, -1)], 'truncated.tif', {type:'image/tiff'});
      const tooShort = raw.slice(0);
      new DataView(tooShort).setUint32(10 + 8*12 + 8, 1, true);
      const incomplete = new File([tooShort], 'one-byte.tif', {type:'image/tiff'});
      const unknown = makeTiff([{...first, compression: 65530}]);
      for (const file of [truncated, incomplete, unknown]) {
        assert(!await load(mt, file), '错误接受了残缺或不支持的图像');
        assert(state.img === image && state.srcHandle === tiffHandle && state.objs === annotations, '旧图或量测改变');
        assert(state.page === 1 && selector.value === '1', '旧页位置被破坏');
      }
    });

    await check('白零 16 位灰度图预览与实际导出逐点一致', async () => {
      const inverted = makeTiff([first, {...second, photo:0}]);
      await load(mt, inverted, tiffHandle);
      selectPage(selector, 1);
      const expected = Uint16Array.from(second.samples, x => 65535 - x);
      assertPage(state, {...second, samples:expected}, 1, inverted, tiffHandle);
      const data = await mt.tiffEncode(mt.renderFlat()).arrayBuffer();
      const view = new DataView(data, UTIF.decode(data)[0].t273[0]);
      expected.forEach((v,i)=>assert(view.getUint16(6*i,true)===v, '灰阶反转错误'));
    });

    await check('换 PNG 清除 TIFF 分页', async () => {
      await load(mt, ordinary, pngHandle);
      assert(state.img && state.img.name === ordinaryName && state.srcHandle === pngHandle, '当前图或句柄未更新成 PNG');
      assert(state.img.w === 37 && state.img.h === 23, 'PNG 像素尺寸不符');
      assertSingleImage(state, selector);
    });

    await check('旧页事件无法改变当前 PNG', () => {
      const image = state.img;
      const toast = element('toast').textContent;
      assert(image && image.name === ordinaryName, '测试需要当前图为 PNG');
      // Emulate the old page value even though the new selector has no options.
      const restoreValue = patch(selector, 'value', '1');
      const errors = [];
      const recordError = event => errors.push(event.message);
      window.addEventListener('error', recordError);
      try {
        selector.dispatchEvent(new Event('change', { bubbles: true }));
      } finally {
        window.removeEventListener('error', recordError);
        restoreValue();
      }
      assert(errors.length === 0 && element('toast').textContent === toast, '旧页事件触发了错误或提示');
      assert(state.img === image && state.srcHandle === pngHandle, '旧页事件改变了当前图片或句柄');
      assertSingleImage(state, selector);
    });

    await check('BMP 原图尺寸、像素和建议文件名', async () => {
      state.anonymous = false;
      state.outFmt = 'bmp';
      const result = await exportClick('btnExport');
      const bmp = new DataView(await result.blob.arrayBuffer());
      assert(result.options.suggestedName === ordinaryStem + '_标注.bmp', 'BMP 建议文件名与源文件及格式不符');
      assert(result.options.startIn === pngHandle, '保存选择器未收到当前图的句柄');
      assert(result.blob.type === 'image/bmp' && bmp.getUint16(0, true) === 0x4d42, '导出内容缺少 BMP 文件头');
      assert(bmp.getInt32(18, true) === 37 && bmp.getInt32(22, true) === 23, 'BMP 文件尺寸应为 37 × 23');
      assert(bmp.getUint16(28, true) === 24, 'BMP 应为 24 位像素');
      const pixelOffset = bmp.getUint32(10, true);
      const stride = Math.ceil(37 * 3 / 4) * 4;
      assert(bmp.byteLength === pixelOffset + 23 * stride, 'BMP 像素数据长度或行填充错误');
      assert([0x06, 0x3a, 0xa1].every((channel, i) => bmp.getUint8(pixelOffset + i) === channel), 'BMP 原图底行颜色错误');
      assert([0x78, 0x45, 0x12].every((channel, i) => bmp.getUint8(pixelOffset + 22 * stride + i) === channel), 'BMP 原图顶行颜色错误');
      assert(result.downloads === 0, 'BMP 保存时走了下载');
      return '37 × 23，24 位 BMP，顶行和底行像素匹配';
    });

    await check('坏 PNG 保留当前图及句柄', async () => {
      const image = state.img;
      assert(image && image.name === ordinaryName, '测试需要当前图为 PNG');
      const broken = new File([new Uint8Array([0, 1, 2, 3])], 'invalid-synthetic.png', { type: 'image/png' });
      await loadInvalid(mt, broken, { kind: 'file', name: broken.name });
      assert(state.img === image && state.srcHandle === pngHandle, '坏 PNG 替换了当前图或句柄');
      assertSingleImage(state, selector);
    });

    await check('慢加载完成后不会覆盖较新的 PNG', async () => {
      const slow = new File([png], 'slow-synthetic.png', { type: 'image/png' });
      const slowHandle = { kind: 'file', name: slow.name };
      const fast = new File([png], 'fast-synthetic.png', { type: 'image/png' });
      const fastHandle = { kind: 'file', name: fast.name };
      const nativeBitmap = window.createImageBitmap;
      assert(typeof nativeBitmap === 'function', '此用例需要 createImageBitmap');
      const bitmap = await deadline(nativeBitmap.call(window, slow), '预解码慢速 PNG 超时');
      let release;
      let signalStarted;
      const slowBitmap = new Promise(resolve => { release = () => resolve(bitmap); });
      const started = new Promise(resolve => { signalStarted = resolve; });
      const restoreBitmap = patch(window, 'createImageBitmap', function (file, ...args) {
        if (file !== slow) return nativeBitmap.call(window, file, ...args);
        signalStarted();
        return slowBitmap;
      });
      try {
        const operation = mt.loadFile(slow, slowHandle);
        assert(operation && typeof operation.then === 'function', '慢速 loadFile 应返回 Promise');
        const slowSettled = operation.then(() => {}, () => {});
        await deadline(started, '慢速请求未进入图像解码');
        await load(mt, fast, fastHandle);
        const winner = state.img;
        assert(winner && winner.name === fast.name && state.srcHandle === fastHandle, '较新的 PNG 未先完成');
        release();
        await deadline(slowSettled, '旧请求释放后未结束');
        await delay();
        assert(state.img === winner && state.srcHandle === fastHandle, '旧请求覆盖了当前图或句柄');
        assertSingleImage(state, selector);
      } finally {
        release();
        restoreBitmap();
        bitmap.close();
      }
    });

    await check('普通 CSV 保留原文件名和量值', async () => {
      await load(mt, ordinary, pngHandle);
      state.anonymous = false;
      setMeasurement(mt);
      const result = await exportClick('btnCsv');
      const csv = await csvSourceField(result.blob);
      assert(csv.name === ordinaryName, '普通 CSV 的文件名字段与源图不符');
      assert(result.options.suggestedName === ordinaryStem + '_测量清单.csv', '普通 CSV 建议文件名与源图不符');
      assert(result.downloads === 0, 'CSV 保存时走了下载');
    });

    await check('五种量测在不同缩放下按图像像素计算', () => {
      const cases = [
        ['distance', [[0,0],[3,4]], 5],
        ['parallel', [[0,0],[10,0],[8,4]], 4],
        ['twoline', [[0,0],[10,0],[2,2],[8,6]], 4],
        ['circle', [[0,5],[5,0],[10,5]], 10],
        ['circle2', [[1,2],[7,10]], 10]
      ];
      const previous = state.scale;
      try {
        for (const zoom of [0.5, 1, 6]) {
          state.scale = zoom;
          for (const [type, pts, expected] of cases) {
            const actual = mt.pxToUm(mt.objGeom({type, pts}).d);
            assert(Math.abs(actual - expected) < 1e-8, type + ' 结果与基准不符');
          }
        }
      } finally { state.scale = previous; }
    });

    await check('跨象限和反向点选的夹角均在 0 到 90 度之间', () => {
      const a=[5,5], b=[2,8], c=[7,7], d=[4,4];
      for (const pts of [[a,b,c,d],[b,a,c,d],[a,b,d,c],[b,a,d,c]]) {
        assert(Math.abs(mt.objGeom({type:'twoline',pts}).ang - 90) < 1e-8, '线段换向后夹角变化');
      }
    });

    await check('清空、撤销、重做与标注显隐', () => {
      element('btnClear').click();
      assert(state.objs.length === 0 && element('btnCsv').disabled, '清空后仍有量测对象');
      element('btnUndo').click();
      assert(state.objs.length === 1, '撤销未恢复对象');
      element('btnRedo').click();
      assert(!state.objs.length, '重做没有清空对象');
      element('btnUndo').click();
      element('tool-hide').click();
      try {
        assert(!state.showAnn && state.objs.length === 1, '隐藏标注改变了数据');
        const original = state.img.canvas.getContext('2d').getImageData(0,0,37,23).data;
        const rendered = mt.renderFlat().getContext('2d').getImageData(0,0,37,23).data;
        assert(original.every((v,i) => v === rendered[i]), '隐藏后仍有多余像素');
      } finally { if (!state.showAnn) element('tool-hide').click(); }
    });

    await check('重新拖动标尺端点须确认，原量测按新比例换算', () => {
      setMeasurement(mt);
      element('tool-calibrate').click();
      assert(!state.cal && state.pendingBar && element('btnCsv').disabled, '标尺调整期间仍在使用旧比例');
      const surface = element('cvOv');
      const rect = surface.getBoundingClientRect();
      function pointer(target, kind, ix) {
        const e = new Event(kind, {cancelable:true});
        Object.assign(e, {button:0, clientX:rect.left+state.ox+ix*state.scale, clientY:rect.top+state.oy+16*state.scale});
        target.dispatchEvent(e);
      }
      pointer(surface,'mousedown',12);
      pointer(window,'mousemove',2);
      element('btnConfirm').click();
      assert(!state.cal, '零长度标尺不能确认');
      pointer(window,'mousemove',22);
      pointer(window,'mouseup',22);
      element('btnConfirm').click();
      assert(state.cal && Math.abs(state.cal.px-20)<1e-6 && Math.abs(mt.pxToUm(5)-2.5)<1e-6, '换算比例没有更新');
      assert(state.objs.length===1 && !element('btnCsv').disabled, '重新标定丢失原量测');
    });

    await check('压缩 TIFF 往返保持图像颜色', async () => {
      const prev = state.img.comp;
      const visible = state.showAnn;
      try {
        state.showAnn = false;
        for (const comp of [8, 32773]) {
          state.img.comp = comp;
          const data = await mt.tiffEncode(mt.renderFlat()).arrayBuffer();
          const page = UTIF.decode(data)[0];
          if (comp === 32773) {
            const stream = new Uint8Array(data, page.t273[0], page.t279[0]);
            let pos=0;
            for (let row=0; row<23; row++) {
              let decoded=0;
              while (decoded<37*3 && pos<stream.length) {
                const n=stream[pos++];
                if (n<128) { decoded+=n+1; pos+=n+1; }
                else if (n>128) { decoded+=257-n; pos++; }
              }
              assert(decoded===37*3, 'PackBits 编码包跨越行边界');
            }
            assert(pos===stream.length, 'PackBits 长度错误');
          }
          UTIF.decodeImage(data, page);
          assert(page.t259[0] === comp && page.width === 37 && page.height === 23, '压缩 TIFF 属性不符');
          const pixels = UTIF.toRGBA8(page);
          const src = state.img.canvas.getContext('2d').getImageData(0,0,37,23).data;
          assert(src.every((v,i) => pixels[i] === v), '压缩 TIFF 像素不符');
        }
      } finally { state.img.comp = prev; state.showAnn = visible; }
    });

    await check('旧式 Deflate 代码 32946 可正常读取', async () => {
      const prev=state.showAnn, comp=state.img.comp;
      state.showAnn=false; state.img.comp=8;
      const data=await mt.tiffEncode(mt.renderFlat()).arrayBuffer();
      state.showAnn=prev; state.img.comp=comp;
      const view=new DataView(data);
      for(let i=10; i<10+view.getUint16(8,true)*12; i+=12) {
        if(view.getUint16(i,true)===259) view.setUint16(i+8,32946,true);
      }
      const legacy=new File([data], 'legacy.tif', {type:'image/tiff'});
      assert(await load(mt,legacy), '旧式 Deflate 读取失败');
      const pixel=state.img.canvas.getContext('2d').getImageData(0,0,37,23).data;
      assert(pixel[0]===0x12 && pixel[1]===0x45 && pixel[2]===0x78, '解压后颜色不符');
      await load(mt, ordinary, pngHandle);
    });

    await check('匿名模式隐藏 CSV 源文件名和导出建议名', async () => {
      assert(state.img && state.img.name === ordinaryName, '测试需要已知的原始文件名');
      state.anonymous = true;
      try {
        setMeasurement(mt);
        const csvResult = await exportClick('btnCsv');
        const text = await csvResult.blob.text();
        assert(!text.toLowerCase().includes(ordinaryStem) && !text.includes('文件名'), '匿名 CSV 仍含原始文件名列');
        assert(text === '序号,量测类型,数值,单位\r\n1,两点间,5.00,μm', '匿名模式没有保留正确的量测值');
        assert(!element('fileName').textContent.includes(ordinaryStem), '顶栏仍含原名');
        state.outFmt = 'bmp';
        const bmpResult = await exportClick('btnExport');
        [[csvResult, '.csv'], [bmpResult, '.bmp']].forEach(([result, extension]) => {
          const name = result.options.suggestedName.toLowerCase();
          assert(name.endsWith(extension) && name.length > extension.length, '匿名建议文件名缺少有效名称或后缀');
          assert(!name.includes(ordinaryStem), '匿名导出的建议文件名仍含原始文件名');
          assert(result.downloads === 0, '匿名导出时走了下载');
        });
      } finally {
        state.anonymous = false;
      }
    });

    await check('特殊文件名安全导出', async () => {
      const special = new File([png], '回归, "合成":*?<>|\r\n图.png', { type: 'image/png' });
      await load(mt, special);
      assert(state.img && state.img.name === special.name, '特殊文件名没有保留在当前图中');
      setMeasurement(mt);
      const result = await exportClick('btnCsv');
      const csv = await csvSourceField(result.blob);
      assert(csv.name === special.name, '带逗号、引号和换行的 CSV 文件名字段无法还原');
      const suggested = result.options.suggestedName;
      assert(suggested.includes('回归') && suggested.endsWith('.csv'), '建议文件名应保留合法的原名内容和 .csv 后缀');
      assert(!/[<>:"/\\|?*\x00-\x1f]/.test(suggested), '建议文件名仍含非法或控制字符');
      assert(result.downloads === 0, '特殊文件名导出时走了下载');
    });

    await check('以公式符号开头的名称按文本导出', async () => {
      await load(mt, new File([png], '=sample.png', { type: 'image/png' }));
      setMeasurement(mt);
      const result = await exportClick('btnCsv');
      const parsed = await csvSourceField(result.blob);
      assert(parsed.name === "'=sample.png", '文件名没有按文本处理');
    });

    await check('取消保存时没有下载', async () => {
      state.outFmt = 'bmp';
      const result = await exportClick('btnExport', 'AbortError');
      assert(result.confirmations === 0, '主动取消后仍询问改用下载');
      assert(result.downloads === 0, '主动取消后仍触发了下载');
    });

    await check('保存失败后拒绝改用下载', async () => {
      state.outFmt = 'bmp';
      const result = await exportClick('btnExport', 'SecurityError');
      assert(result.confirmations === 1, '保存失败后应询问一次是否改用下载');
      assert(result.downloads === 0, '拒绝后仍触发了下载');
    });

    await check('实线标尺覆盖 100 列，候选和确认长度均为 100 px', async () => {
      const bar=document.createElement('canvas'); bar.width=640; bar.height=120;
      const g=bar.getContext('2d');
      g.fillStyle='#000000';g.fillRect(0,0,640,120);
      g.fillStyle='#ffffff';g.fillRect(50,94,100,3);
      const blob=await deadline(new Promise(r=>bar.toBlob(r,'image/png')), '合成标尺超时');
      assert(await load(mt,new File([blob],'scale.png',{type:'image/png'})), '载入标尺失败');
      assert(state.calCands.length && state.calCands[0].px===100, '未找到 100 px 标尺');
      element('btnAuto').click();
      assert(state.pendingBar.px===100 && !state.cal, '候选长度和采用后不一致');
      element('calUnit').value='μm';element('calValue').value='10';element('btnConfirm').click();
      assert(state.cal && state.cal.px===100 && mt.pxToUm(50)===5, '确认后比例错误');
    });

    await check('版本、署名、许可与关于弹窗', () => {
      assert(document.title.endsWith(element('version').textContent), '页面标题与版本号不一致');
      const dialog = element('aboutDialog');
      assert(dialog.localName === 'dialog' && !dialog.open, '关于弹窗的初始状态不正确');
      element('btnAbout').click();
      try {
        assert(dialog.open, '点击关于按钮后弹窗未打开');
        assert(dialog.querySelector('.about-version').textContent === element('version').textContent, '关于的版本不一致');
        assert(dialog.querySelector('a').href === 'https://github.com/cui-2017', '署名链接不符');
        const project = element('projectLicense').textContent;
        assert(['MIT License', 'Copyright (c) 2026 cui-2017', 'Permission is hereby granted', 'THE SOFTWARE IS PROVIDED'].every(s => project.includes(s)), '缺少项目 MIT 许可');
        const notices = element('thirdPartyNotices').textContent;
        assert(['utif 3.1.0', 'pako 2.1.0', 'lib/zlib/README', 'Copyright 2014 Mozilla Foundation',
          'Copyright (C) 2011 notmasteryet', 'END OF TERMS AND CONDITIONS'].every(s => notices.includes(s)), '缺少依赖声明');
        element('btnCloseAbout').click();
        assert(!dialog.open, '点击关闭按钮后弹窗仍打开');
      } finally {
        if (dialog.open) dialog.close();
      }
    });
  }

  async function run() {
    const checks = [];
    const restore = [];
    function addFailure(name, error) {
      checks.push({ name, ok: false, detail: error && error.message ? error.message : String(error) });
    }
    async function check(name, test) {
      try {
        checks.push({ name, ok: true, detail: (await test()) || '通过' });
      } catch (error) {
        addFailure(name, error);
      }
    }

    try {
      await runChecks(check, restore);
    } catch (error) {
      addFailure('回归初始化', error);
    } finally {
      for (const reset of restore.reverse()) {
        try {
          reset();
        } catch (error) {
          addFailure('恢复浏览器 API', error);
        }
      }
      const failed = checks.filter(checkResult => !checkResult.ok).length;
      const passed = checks.length - failed;
      window.__TEST_RESULTS = { passed, failed, checks };
      const output = document.createElement('output');
      output.id = 'test-results';
      output.dataset.status = failed ? 'fail' : 'pass';
      output.setAttribute('role', 'status');
      output.style.cssText = 'position:fixed;right:12px;bottom:38px;z-index:100;padding:8px 12px;' +
        'border-radius:6px;color:white;max-width:70vw;background:' + (failed ? '#9b2626' : '#21613d');
      output.textContent = '浏览器回归 ' + passed + ' 项通过 / ' + failed + ' 项失败';
      if (failed) {
        output.style.whiteSpace = 'pre-wrap';
        output.textContent += '\n' + checks.filter(result => !result.ok).map(result => result.name + ' · ' + result.detail).join('\n');
      }
      document.body.appendChild(output);
    }
  }

  function start() { setTimeout(run, 0); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
