/*!
 * grader.js — 判分
 * 支持：number / integer / fraction / expression / choice / text
 */
(function (global) {
  'use strict';

  function toHalfWidth(s) {
    return String(s)
      .replace(/[！-～]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); })
      .replace(/　/g, ' ')
      .replace(/×/g, '*').replace(/÷/g, '/').replace(/（/g, '(').replace(/）/g, ')')
      .replace(/，/g, ',').replace(/。/g, '.').replace(/－/g, '-')
      .replace(/／/g, '/');
  }

  /** 从"3/4" "0.75" "0.75米" "75%" 中解析出数值；失败返回 NaN */
  function parseNumberLoose(raw) {
    if (raw === null || raw === undefined) return NaN;
    var s = toHalfWidth(String(raw)).trim().replace(/\s+/g, '');
    if (!s) return NaN;
    var pct = false;
    if (/%$/.test(s)) { pct = true; s = s.replace(/%$/, ''); }
    var m = s.match(/^[-+]?\d+(\.\d+)?(\/[-+]?\d+(\.\d+)?)?/);
    if (!m) return NaN;
    var t = m[0];
    var v;
    if (t.indexOf('/') > 0) {
      var p = t.split('/');
      var d = parseFloat(p[1]);
      if (!d) return NaN;
      v = parseFloat(p[0]) / d;
    } else {
      v = parseFloat(t);
    }
    if (pct) v = v / 100;
    return v;
  }

  function normText(raw) {
    return toHalfWidth(String(raw == null ? '' : raw))
      .replace(/\s+/g, '')
      .replace(/\^/g, '')
      .toLowerCase();
  }

  function normExpr(raw) {
    return normText(raw)
      .replace(/·/g, '*')
      .replace(/[{}]/g, '')
      .replace(/\)\(/g, ')*(')
      .replace(/(\d)([a-z(])/g, '$1*$2');
  }

  function toleranceOf(q) {
    if (q.tolerance !== undefined && q.tolerance !== null) return q.tolerance;
    if (q.digits !== undefined && q.digits !== null) return 0.5 * Math.pow(10, -q.digits);
    return 1e-6;
  }

  /**
   * @returns {{ok:boolean, given:string, expected:string, comment:string}}
   */
  function grade(q, input) {
    var expected = q.display;
    var given = input;
    var ok = false, comment = '';

    if (q.type === 'choice') {
      var picked = input;
      /* ★ 未作答绝不能算对：正确答案是 A（下标 0）时，Number(null) === 0 曾把空答案判成对。
         2026-12-04 一次试卷里 y2wq-22 / y2wq-28 两题就是这样被误判为答对。 */
      var hasPick = Array.isArray(picked) ? picked.length > 0 : (picked !== null && picked !== undefined);
      if (Array.isArray(q.correctIndex)) {
        var set = {}; (picked || []).forEach(function (i) { set[i] = 1; });
        var need = q.correctIndex;
        ok = hasPick && need.length === (picked || []).length && need.every(function (i) { return set[i]; });
        given = (picked || []).map(function (i) { return q.options[i]; }).join('、');
      } else {
        ok = hasPick && Number(picked) === Number(q.correctIndex);
        given = picked === undefined || picked === null ? '' : q.options[picked];
      }
      expected = Array.isArray(q.correctIndex)
        ? q.correctIndex.map(function (i) { return q.options[i]; }).join('、')
        : q.options[q.correctIndex];
      return { ok: ok, given: given || '（未作答）', expected: expected, comment: comment };
    }

    if (q.type === 'match') {
      var links = input || [];
      var L = q.leftItems || [], R = q.rightItems || [];
      var connL = {}, connR = {}, allOk = true;
      links.forEach(function (lk) {
        var l = lk[0], r = lk[1];
        connL[l] = 1; connR[r] = 1;
        if (!L[l] || !R[r] || String(L[l].key) !== String(R[r].key)) allOk = false;
      });
      var allConnected = L.length > 0;
      for (var li = 0; li < L.length; li++) if (!connL[li]) allConnected = false;
      given = links.map(function (lk) { return '左' + (lk[0] + 1) + '→右' + (lk[1] + 1); }).join('；');
      expected = L.map(function (it, i) {
        var ri = -1;
        for (var j = 0; j < R.length; j++) if (String(R[j].key) === String(it.key)) { ri = j; break; }
        return '左' + (i + 1) + '→右' + (ri + 1);
      }).join('；');
      return { ok: allOk && allConnected, given: given || '（未作答）', expected: expected, comment: (allOk && !allConnected) ? '有钟面没有连线' : '' };
    }

    if (q.type === 'text') {
      var g = normText(input);
      var alts = [q.value].concat(q.alternatives || []);
      ok = alts.some(function (a) { return normText(a) === g; });
      return { ok: ok, given: String(input || '').trim() || '（未作答）', expected: expected, comment: comment };
    }

    if (q.type === 'expression') {
      ok = normExpr(input) === normExpr(q.value);
      return { ok: ok, given: String(input || '').trim() || '（未作答）', expected: expected, comment: comment };
    }

    // 数值类
    var v = parseNumberLoose(input);
    if (isNaN(v)) {
      return { ok: false, given: String(input || '').trim() || '（未作答）', expected: expected, comment: '无法识别为数字' };
    }
    var tol = toleranceOf(q);
    if (q.type === 'integer') {
      ok = Math.abs(v - Math.round(q.value)) < 1e-6 && Math.abs(v - Math.round(v)) < 1e-6;
    } else {
      ok = Math.abs(v - q.value) <= tol + 1e-12;
    }
    given = String(input).trim();
    return { ok: ok, given: given, expected: expected, comment: comment };
  }

  global.Grader = { grade: grade, parseNumberLoose: parseNumberLoose, normText: normText };
})(window);
