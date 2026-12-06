/*!
 * app.js — 一次一百分 主界面逻辑
 */
(function (global) {
  'use strict';

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  var session = null;     // {mode, queue:[{id,reason}], idx, results:[], sigCount:{}}
  var curQ = null;        // 当前题目实例
  var curChoice = null;   // 选择题当前选项
  var matchLinks = [];    // 连线配对题当前的连接（[[左下标,右下标], ...]）
  var locked = false;
  var paper = null;       // {questions:[], answers:{}, graded:false}
  var lastResults = null; // 最近一轮的作答结果（用于生成可读答卷汇总邮件）
  var ppSizeTouched = false; // 用户是否手动改过组卷题量（手动改后不再被来源联动覆盖）
  var ppTimerTouched = false; // 用户是否手动改过限时分钟数（改后不再被官方折算覆盖）
  var paperTimer = null;      // 限时卷倒计时状态 {deadline,totalMs,tick,warned}
  var saveRunTimer = null;    // 「进行中的限时卷」落盘防抖句柄

  /* ---------------- 基础工具 ---------------- */
  function toast(msg) {
    var t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(function () { t.classList.remove('show'); }, 2000);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function fmtDate(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  function fmtDue(ts) {
    var diff = ts - Date.now();
    if (diff <= 0) return '待检测';
    var d = Math.ceil(diff / 86400000);
    return d + ' 天后';
  }
  function reasonPill(r) {
    var map = {
      wrong: ['wrong', '错题重练'], new: ['new', '新题型'], review: ['review', '抽样检测'],
      topic: ['', '专项'], random: ['', '抽测'], extra: ['', '巩固']
    };
    var m = map[r] || ['', ''];
    return '<span class="pill ' + m[0] + '">' + m[1] + '</span>';
  }
  function stars(n) { return '★'.repeat(n) + '☆'.repeat(Math.max(0, 5 - n)); }

  /* ---------------- Tab 切换 ---------------- */
  function switchView(name) {
    $$('#tabs button').forEach(function (b) { b.classList.toggle('active', b.dataset.view === name); });
    ['practice', 'paper', 'wrong', 'stats', 'bank', 'manage'].forEach(function (v) {
      $('#view-' + v).classList.toggle('hidden', v !== name);
    });
    var wide = (name === 'bank' || name === 'manage');
    document.body.classList.toggle('view-wide', wide);
    if (name === 'stats') renderStats();
    if (name === 'wrong') renderWrong();
    if (name === 'bank') renderBank();
    if (name === 'manage') renderManage();
    window.scrollTo(0, 0);
  }
  /* 系统管理界面：进入时刷新一下设置项，避免数值没回填 */
  function renderManage() { fillSettings(); }

  /* ---------------- 练习：开始 ---------------- */
  function renderStart() {
    var s = SRS.stats(), st = Store.settings();
    $('#pStats').innerHTML = [
      stat(s.mastered, '已掌握题型'),
      stat(s.wrong, '待清错题'),
      stat(s.due, '到期待检测'),
      stat(s.accuracy + '%', '总正确率')
    ].join('');
    $('#wrongCount').textContent = s.wrong;
    $('#dueCount').textContent = s.due;
    $('#mStreak').textContent = st.masterStreak;

    var topics = Bank.topics();
    $('#topicBtns').innerHTML = topics.length
      ? topics.map(function (t) { return '<button class="btn sm" data-topic="' + esc(t) + '">' + esc(t) + '</button>'; }).join('')
      : '<span class="small muted">题库为空，先在「题库管理」导入题目。</span>';
  }
  function stat(n, l) { return '<div class="stat"><div class="n">' + n + '</div><div class="l">' + l + '</div></div>'; }

  function startSession(mode, topic) {
    var st = Store.settings();
    var list = SRS.buildSession({ mode: mode, topic: topic });
    if (!list.length) { toast(mode === 'wrong' ? '错题本是空的，先去练一轮吧' : '题库里没有可用题目'); return; }
    session = { mode: mode, topic: topic, queue: list, idx: 0, results: [], sigCount: {}, startedAt: Date.now(), runId: newRunId('R') };
    locked = false;
    $('#pStart').classList.add('hidden');
    $('#pResult').classList.add('hidden');
    $('#pQuiz').classList.remove('hidden');
    nextQuestion();
  }

  /* ---------------- 练习：出题 ---------------- */
  function nextQuestion() {
    if (!session) return;
    if (session.idx >= session.queue.length) { finishSession(); return; }
    var item = session.queue[session.idx];
    var tpl = Bank.byId(item.id);
    if (!tpl) { session.idx++; return nextQuestion(); }

    var q = null, tries = 0;
    while (tries++ < 6 && !q) {
      var cand = Generator.instantiate(tpl, { count: session.sigCount });
      if (cand && !session.results.some(function (r) { return r.sig === cand.sig; })) q = cand;
      else if (cand) q = cand;
    }
    if (!q) { session.idx++; return nextQuestion(); }

    curQ = q; curChoice = null; locked = false; matchLinks = [];
    session.sigCount[q.sig] = (session.sigCount[q.sig] || 0) + 1;

    var st = SRS.state(tpl.id);
    $('#qProgress').textContent = (session.idx + 1) + ' / ' + session.queue.length;
    $('#qBar').style.width = ((session.idx) / session.queue.length * 100) + '%';
    $('#qBadges').innerHTML =
      reasonPill(item.reason) +
      '<span class="pill">' + esc(tpl.subject || '') + ' · ' + esc(tpl.topic || '') + '</span>' +
      '<span class="pill">' + stars(tpl.difficulty || 2) + '</span>' +
      (st.seen ? '<span class="pill ' + (st.mastered ? 'ok' : '') + '">已练 ' + st.seen + ' 次 · 连对 ' + st.streak + '</span>' : '');

    renderQuestionCard(q, tpl);
    renderBugFeedback('#qfb', tpl.id, q);
    window.scrollTo(0, 0);
  }

  /* ---------- 连线配对题（match） ---------- */
  function computeCorrectLinks(q) {
    var out = [];
    (q.leftItems || []).forEach(function (L, i) {
      (q.rightItems || []).forEach(function (R, j) {
        if (L.key === R.key) out.push([i, j]);
      });
    });
    return out;
  }

  function matchWidgetHtml(q, key) {
    var h = '<div class="match-wrap" data-qkey="' + esc(key) + '">' +
      '<svg class="match-lines"></svg>' +
      '<div class="match-col match-L">' +
      (q.leftItems || []).map(function (it, i) {
        return '<div class="mitem" data-side="L" data-i="' + i + '">' + it.svg + '</div>';
      }).join('') + '</div>' +
      '<div class="match-col match-R">' +
      (q.rightItems || []).map(function (it, j) {
        return '<div class="mitem" data-side="R" data-i="' + j + '">' + it.svg + '</div>';
      }).join('') + '</div>' +
      '</div>';
    return h;
  }

  function setupMatch(mw, q, getLinks, setLinks, opts) {
    opts = opts || {};
    var svg = mw.querySelector('.match-lines');
    var pend = null; // 待连的左项 {side:'L', i}

    function items(side) {
      return Array.prototype.slice.call(mw.querySelectorAll('.mitem[data-side="' + side + '"]'));
    }
    function linkIdx(ln, l, r) {
      for (var k = 0; k < ln.length; k++) if (ln[k][0] === l && ln[k][1] === r) return k;
      return -1;
    }
    function redraw() {
      var Ls = items('L'), Rs = items('R');
      var ln = getLinks() || [];
      var correct = opts.correctLinks || [];
      var drawn = ln.map(function (lk) {
        var ok = correct.some(function (c) { return c[0] === lk[0] && c[1] === lk[1]; });
        return { lk: lk, ok: ok, dash: false };
      });
      if (opts.locked && correct.length) {
        correct.forEach(function (c) {
          if (linkIdx(ln, c[0], c[1]) < 0) drawn.push({ lk: c, ok: true, dash: true });
        });
      }
      var w = mw.clientWidth, hgt = mw.clientHeight;
      svg.setAttribute('viewBox', '0 0 ' + w + ' ' + hgt);
      svg.setAttribute('width', w);
      svg.setAttribute('height', hgt);
      var mr = mw.getBoundingClientRect(), s = '';
      drawn.forEach(function (o) {
        var lEl = Ls[o.lk[0]], rEl = Rs[o.lk[1]];
        if (!lEl || !rEl) return;
        var lr = lEl.getBoundingClientRect(), rr = rEl.getBoundingClientRect();
        var x1 = lr.right - mr.left, y1 = lr.top + lr.height / 2 - mr.top;
        var x2 = rr.left - mr.left, y2 = rr.top + rr.height / 2 - mr.top;
        s += '<line x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1) + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) +
          '" stroke="' + (o.ok ? '#16a34a' : '#dc2626') + '" stroke-width="3" stroke-linecap="round"' +
          (o.dash ? ' stroke-dasharray="6 6"' : '') + ' opacity="0.9"/>';
      });
      svg.innerHTML = s;
      Ls.forEach(function (el, i) {
        var has = ln.some(function (lk) { return lk[0] === i; });
        el.classList.toggle('conn', has);
        el.classList.toggle('pend', !!(pend && pend.side === 'L' && pend.i === i));
      });
      Rs.forEach(function (el, j) {
        var has = ln.some(function (lk) { return lk[1] === j; });
        el.classList.toggle('conn', has);
        el.classList.toggle('pend', !!(pend && pend.side === 'R' && pend.i === j));
      });
    }

    function clickItem(side, i) {
      if (opts.locked) return;
      var ln = getLinks() || [];
      if (side === 'L') {
        if (pend && pend.side === 'L' && pend.i === i) { pend = null; redraw(); return; }
        // 点已连的左项 = 取消它的连线
        var beforeL = ln.length;
        for (var k = ln.length - 1; k >= 0; k--) if (ln[k][0] === i) ln.splice(k, 1);
        if (ln.length !== beforeL) { setLinks(ln); pend = null; redraw(); return; }
        pend = { side: 'L', i: i };
        redraw();
        return;
      }
      // 右项
      if (!pend) {
        // 没有待连左项：点已连的右项 = 取消它的连线
        var beforeR = ln.length;
        for (var k2 = ln.length - 1; k2 >= 0; k2--) if (ln[k2][1] === i) ln.splice(k2, 1);
        if (ln.length !== beforeR) { setLinks(ln); redraw(); }
        return;
      }
      var l = pend.i;
      // 1:1：清掉该左项与该右项的旧连线后连新线
      for (var k3 = ln.length - 1; k3 >= 0; k3--) if (ln[k3][0] === l || ln[k3][1] === i) ln.splice(k3, 1);
      ln.push([l, i]);
      pend = null;
      setLinks(ln);
      redraw();
    }

    items('L').forEach(function (el) {
      el.addEventListener('click', function () { clickItem('L', +el.dataset.i); });
    });
    items('R').forEach(function (el) {
      el.addEventListener('click', function () { clickItem('R', +el.dataset.i); });
    });
    window.addEventListener('resize', redraw);
    redraw();
  }

  function renderQuestionCard(q, tpl) {
    var h = '<div class="stem">' + q.stemHtml + '</div>';
    if (q.diagramSvg) h += '<div class="diagram-wrap">' + q.diagramSvg + '</div>';
    if (q.type === 'choice') {
      var multi = Array.isArray(q.correctIndex);
      h += '<div class="opts">' + q.options.map(function (o, i) {
        var g = (q.optionsSvg && q.optionsSvg[i]) ? '<span class="opt-svg">' + q.optionsSvg[i] + '</span>' : '';
        return '<div class="opt" data-i="' + i + '"><span class="k">' + optLetter(i) + '</span>' + (o ? '<span>' + o + '</span>' : '') + g + '</div>';
      }).join('') + '</div>';
      if (multi) h += '<div class="small muted">本题为多选</div>';
      h += '<div class="row"><button class="btn primary" id="btnSubmit">提交答案</button></div>';
    } else if (q.type === 'match') {
      h += matchWidgetHtml(q, q.key);
      h += '<div class="small muted" style="margin:4px 0 8px">先点左边一个钟面，再点右边对应的电子钟；点已连的项可取消连线。</div>';
      h += '<div class="row"><button class="btn primary" id="btnSubmit">提交答案</button></div>';
    } else {
      var ph = q.type === 'fraction' ? '如 3/4 或 0.75' : (q.type === 'expression' ? '如 3x+5' : '填写答案');
      h += '<div class="answer-box">' +
        '<input type="text" id="ansInput" autocomplete="off" placeholder="' + ph + '">' +
        (q.unit ? '<span class="unit">' + esc(q.unit) + '</span>' : '') +
        '<button class="btn primary" id="btnSubmit">提交</button>' +
        '</div>';
      if (q.hint) h += '<p class="small muted" style="margin-top:10px">提示：' + q.hint + '</p>';
    }
    if (tpl.image) h += '<p class="small" style="margin-top:12px"><a href="javascript:;" id="lnkOrig">📷 查看原题</a>' +
      '<div id="origImg" class="hidden"><img src="' + esc(tpl.image) + '" alt="原题" style="max-width:100%;margin-top:8px;border:1px solid var(--border);border-radius:10px"></div></p>';
    if (tpl.source) h += '<p class="small muted" style="margin-top:14px">来源：' + esc(tpl.source) + '</p>';
    $('#qcard').innerHTML = h;
    var lk = $('#lnkOrig');
    if (lk) lk.addEventListener('click', function () { $('#origImg').classList.toggle('hidden'); });

    $$('#qcard .opt').forEach(function (el) {
      el.addEventListener('click', function () {
        if (locked) return;
        var i = +el.dataset.i;
        if (Array.isArray(q.correctIndex)) {
          curChoice = curChoice || [];
          var p = curChoice.indexOf(i);
          if (p >= 0) curChoice.splice(p, 1); else curChoice.push(i);
          $$('#qcard .opt').forEach(function (e2) { e2.classList.toggle('sel', curChoice.indexOf(+e2.dataset.i) >= 0); });
        } else {
          curChoice = i;
          $$('#qcard .opt').forEach(function (e2) { e2.classList.toggle('sel', +e2.dataset.i === i); });
        }
        var b = $('#btnSubmit'); if (b) b.disabled = false;
      });
    });
    var mw = $('#qcard .match-wrap');
    if (mw && q.type === 'match') {
      setupMatch(mw, q, function () { return matchLinks; }, function (l) {
        matchLinks = l; var b = $('#btnSubmit'); if (b) b.disabled = false;
      }, { locked: false });
    }
    var bs = $('#btnSubmit');
    if (bs && (q.type === 'choice' || q.type === 'match')) bs.disabled = true;
    if (bs) bs.addEventListener('click', submitAnswer);
    var inp = $('#ansInput');
    if (inp) {
      inp.focus();
      inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') submitAnswer(); });
    }
  }

  function submitAnswer() {
    if (locked || !curQ) return;
    var input;
    if (curQ.type === 'choice') {
      if (curChoice === null || (Array.isArray(curChoice) && !curChoice.length)) { toast('先选一个答案'); return; }
      input = curChoice;
    } else if (curQ.type === 'match') {
      input = (matchLinks || []).slice();
      if (!input.length) { toast('先把左边的钟面和右边的电子钟连起来'); return; }
    } else {
      input = ($('#ansInput').value || '').trim();
      if (!input) { toast('请先填写答案'); return; }
    }
    locked = true;
    var res = Grader.grade(curQ, input);
    var tpl = curQ.tpl;

    // 记录进度 / 错题本 / 历史
    SRS.record(tpl.id, res.ok, { given: res.given, expected: res.expected, stem: curQ.stemText, vars: curQ.vars, lang: curQ.lang });
    Store.pushHistory({
      ts: Date.now(), tid: tpl.id, ok: res.ok, given: res.given, expected: res.expected,
      stem: curQ.stemText, topic: tpl.topic || '', mode: session ? session.mode : 'paper'
    });
    session.results.push({
      tid: tpl.id, sig: curQ.sig, ok: res.ok, given: res.given, expected: res.expected,
      stem: curQ.stemText, stemHtml: curQ.stemHtml, solution: curQ.solutionHtml, type: curQ.type,
      pickedIndex: curQ.type === 'choice' ? (Array.isArray(curChoice) ? curChoice.slice() : curChoice) : null
    });
    // 错题当场换数重练
    if (!res.ok && Store.settings().retryInSession) {
      session.queue.push({ id: tpl.id, reason: 'wrong' });
      $('#qProgress').textContent = (session.idx + 1) + ' / ' + session.queue.length;
    }

    renderFeedback(res, curQ);
    if (curQ.type === 'match') {
      var mw2 = $('#qcard .match-wrap');
      if (mw2) setupMatch(mw2, curQ, function () { return matchLinks; }, function () {}, { locked: true, correctLinks: computeCorrectLinks(curQ) });
    }
  }

  function renderFeedback(res, q) {
    var h = '<div class="feedback ' + (res.ok ? 'ok' : 'bad') + '">' +
      '<div class="title">' + (res.ok ? '✓ 答对了' : '✗ 再想想') + (res.comment ? '（' + esc(res.comment) + '）' : '') + '</div>' +
      '<div class="kv"><span>你的答案：<b>' + esc(res.given) + '</b></span>' +
      (res.ok ? '' : '<span>正确答案：<b>' + esc(res.expected) + (q.unit ? ' ' + esc(q.unit) : '') + '</b></span>') + '</div>';
    if (!res.ok && q.solutionHtml) h += '<div class="solution"><b>解题思路</b><br>' + q.solutionHtml + '</div>';
    else if (q.solutionHtml) h += '<div class="solution">' + q.solutionHtml + '</div>';

    var st = SRS.state(q.tplId);
    h += '<div class="small muted" style="margin-top:10px">' +
      (res.ok
        ? '连续答对 ' + st.streak + ' 次' + (st.mastered ? ' · 已掌握，将在 ' + fmtDue(st.due) + '抽样检测' : '（连对 ' + Store.settings().masterStreak + ' 次即掌握）')
        : '已加入错题本，下次测试会换一组数值再考你') +
      '</div>';
    h += '<div class="row" style="margin-top:12px"><button class="btn primary" id="btnNext">' +
      (session && session.idx + 1 < session.queue.length ? '下一题' : '查看成绩') + '</button></div></div>';
    $('#qfb').innerHTML = h;
    $('#btnNext').addEventListener('click', function () { session.idx++; nextQuestion(); });
    $('#btnNext').focus();
  }

  function finishSession() {
    if (!session) return;                      // 已结束的轮次不能再次结束
    $('#pQuiz').classList.add('hidden');
    $('#pResult').classList.remove('hidden');
    var rs = session.results;
    var ok = rs.filter(function (r) { return r.ok; }).length;
    var pct = rs.length ? Math.round(ok / rs.length * 100) : 0;
    $('#rStats').innerHTML = [
      stat(pct, '本轮得分'),
      stat(ok + '/' + rs.length, '答对题数'),
      stat(rs.filter(function (r) { return !r.ok; }).length, '本轮错题'),
      stat(Math.round((Date.now() - session.startedAt) / 1000) + 's', '用时')
    ].join('');
    $('#rList').innerHTML = rs.map(function (r, i) {
      return '<div class="list-item">' +
        '<div class="t">' + (i + 1) + '. <span class="pill ' + (r.ok ? 'ok' : 'wrong') + '">' + (r.ok ? '对' : '错') + '</span> ' + r.stemHtml + '</div>' +
        (r.ok ? '' : '<div class="small">你写了 <b>' + esc(r.given) + '</b>；正确答案 <b>' + esc(r.expected) + '</b></div>' +
          (r.solution ? '<div class="small muted">' + r.solution + '</div>' : '')) +
        '</div>';
    }).join('') || '<p class="muted">本轮没有作答记录。</p>';
    lastResults = rs;
    /* 一道都没答就退出：只给学生看结果页，不发空汇报
       （旧版会发一封「本轮答卷汇总」为空、只有旧进度快照的邮件） */
    if (rs.length) autoMailReport('练习', roundSummaryText(rs), session.runId);
    session = null;
  }

  /* ---------------- 组卷 ---------------- */
  function fillPaperSelects() {
    var subs = Bank.subjects();
    $('#ppSubject').innerHTML = '<option value="">全部</option>' + subs.map(function (s) { return '<option>' + esc(s) + '</option>'; }).join('');
    refreshTopics();
    renderSourceChecklist('#ppSources', '#ppSrcCount', '#ppSrcAll', '#ppSrcNone');
  }
  function refreshTopics() {
    var sub = $('#ppSubject').value;
    var ts = Bank.topics(sub || null);
    $('#ppTopic').innerHTML = '<option value="">全部</option>' + ts.map(function (t) { return '<option>' + esc(t) + '</option>'; }).join('');
  }
  function sourceSetOf(t) {
    if (t.sourceSet) return t.sourceSet;
    var s = t.source || '';
    return s.replace(/\s*Q\d+[a-z]?$/i, '') || '(未标注来源)';
  }
  function renderSourceChecklist(boxId, countId, allId, noneId) {
    var seen = {}, list = [];
    Bank.all().forEach(function (t) {
      var s = sourceSetOf(t);
      if (!seen[s]) { seen[s] = 1; list.push(s); }
    });
    list.sort();
    var box = $(boxId);
    box.innerHTML = list.map(function (s) {
      return '<label class="srcitem"><input type="checkbox" value="' + esc(s) + '"> ' + esc(s) + '</label>';
    }).join('');
    box.addEventListener('change', syncPaperSizeDefault);   // 勾选/取消来源 → 联动默认题量
    if (!box.dataset.timerHook) {                           // 只挂一次（innerHTML 重设不影响 box 自身的监听）
      box.dataset.timerHook = '1';
      box.addEventListener('change', function () { refreshPaperTimerUI(); });
    }
    if (countId) $(countId).textContent = list.length + ' 个来源';
    if (allId) $(allId).onclick = function () { Array.prototype.forEach.call(box.querySelectorAll('input'), function (c) { c.checked = true; }); syncPaperSizeDefault(); };
    if (noneId) $(noneId).onclick = function () { Array.prototype.forEach.call(box.querySelectorAll('input'), function (c) { c.checked = false; }); syncPaperSizeDefault(); };
  }
  function checkedSources(boxId) {
    return Array.prototype.slice.call($$(boxId + ' input:checked')).map(function (c) { return c.value; });
  }

  /* 所选「卷子」（试题来源）里，一份卷子平均有多少题 —— 用作组卷默认题量 */
  function avgQuestionsOfSources(srcs) {
    var all = Bank.all();
    var counts = {};
    all.forEach(function (t) { var s = sourceSetOf(t); counts[s] = (counts[s] || 0) + 1; });
    var sets = (srcs && srcs.length) ? srcs : Object.keys(counts);
    var total = 0, n = 0;
    sets.forEach(function (s) { if (counts[s]) { total += counts[s]; n++; } });
    return n ? Math.round(total / n) : 0;
  }
  /* 勾选来源时把题量默认成所选卷子的平均题数（用户手动改过后不再覆盖） */
  function syncPaperSizeDefault() {
    if (ppSizeTouched) return;
    var srcs = checkedSources('#ppSources');
    if (!srcs.length) return;            // 没选具体卷子时不动默认值
    var v = avgQuestionsOfSources(srcs);
    if (v > 0) { var el = $('#ppSize'); if (el) el.value = Math.max(1, Math.min(60, v)); }
  }

  /* ================= 限时（试卷属性 → 本次题量 → 倒计时） =================
   * 试卷的官方限时写在 data/papers.json（WorkBuddy 联网检索官方规则后填写，见 PIPELINE.md §10），
   * 折算规则：限时 = 官方整卷分钟 × 本次题量 ÷ 试卷总题数（见 assets/js/papers.js）。
   * 倒计时底栏是 position:fixed，所以上下滚动窗口始终可见；
   * 截止时刻还存在本机（进行中的卷子），刷新/重开页面按原 deadline 继续，不会把时钟刷新掉。 */

  /* 组卷面板里参与折算的模板：优先按勾选的「试题来源」，没勾就按科目/知识点筛 */
  function paperLimitTemplates() {
    var srcs = checkedSources('#ppSources');
    var sub = ($('#ppSubject') || {}).value || '';
    var topic = ($('#ppTopic') || {}).value || '';
    return Bank.all().filter(function (t) {
      if (sub && (t.subject || '') !== sub) return false;
      if (topic && (t.topic || '') !== topic) return false;
      if (srcs.length && srcs.indexOf(sourceSetOf(t)) < 0) return false;
      return true;
    });
  }
  function paperTimerOn() { return !!($('#ppTimerOn') && $('#ppTimerOn').checked); }

  /* 组卷面板：显示「官方限时 → 按本次题量折算」，并把折算值填进分钟框。
     用户手动改过分钟数就不再覆盖（标记「自定义」），点「按官方折算」可恢复自动。 */
  function refreshPaperTimerUI(force) {
    var minEl = $('#ppTimerMin'), tag = $('#ppTimerTag'), info = $('#ppTimerInfo'), srcEl = $('#ppTimerSrc');
    if (!minEl || !info) return null;
    var size = Math.max(1, Math.min(60, +$('#ppSize').value || 10));
    var tpls = paperLimitTemplates();
    var auto = Papers.plan({ templates: tpls, picked: size });
    if (force || !ppTimerTouched) { minEl.value = auto.minutes || 1; ppTimerTouched = false; }
    var manual = ppTimerTouched ? Math.max(1, Math.round(+minEl.value || 0)) : 0;
    var shown = manual ? Papers.plan({ templates: tpls, picked: size, override: manual }) : auto;
    if (tag) {
      tag.textContent = !paperTimerOn() ? '不限时'
        : (manual ? '自定义' : (shown.estimated ? '估算' : (shown.official ? '官方限时' : '推算')));
      tag.className = 'pill' + (!paperTimerOn() || manual || shown.estimated ? '' : (shown.official ? ' ok' : ' review'));
    }
    if (srcEl) {
      var p0 = shown.known[0];
      srcEl.textContent = p0 ? '· ' + (p0.official ? '官方' : '推算') + ' ' + p0.minutes + '′ / ' + p0.totalQuestions + ' 题 · 核对于 ' + ((p0.timeLimit && p0.timeLimit.checkedAt) || '—') : '';
      srcEl.title = p0 && p0.timeLimit ? (p0.timeLimit.source || p0.timeLimit.basis || '') : '';
    }
    info.innerHTML = paperTimerOn()
      ? esc(Papers.explain(shown)) + '　时长可以直接改（改完按「自定义」算）。'
      : '未启用限时：这一卷慢慢做，不计时。';
    return shown;
  }

  /* 真正出卷时用「实际抽到的题」再算一次——题量可能与请求的不同；手动改过则尊重手动值 */
  function paperLimitMinutesFor(picked) {
    var tpls = picked.map(function (q) { return q.tpl; });
    var plan = Papers.plan({ templates: tpls, picked: picked.length });
    if (!paperTimerOn()) return { minutes: 0, plan: plan, custom: false };
    if (ppTimerTouched) {
      var v = Math.max(1, Math.round(+($('#ppTimerMin').value) || 0));
      if (v > 0) return { minutes: v, plan: Papers.plan({ templates: tpls, picked: picked.length, override: v }), custom: true };
    }
    return { minutes: plan.minutes, plan: plan, custom: false };
  }

  /* ---------- 倒计时（固定底栏） ---------- */
  function timerEls() {
    return { bar: $('#paperTimer'), clock: $('#timerClock'), msg: $('#timerMsg'), info: $('#timerInfo'), prog: $('#timerProg') };
  }
  /* 底栏上一行小字：把「限时几分钟、怎么来的」讲清楚 */
  function paperLimitInfoText() {
    if (!paper || !paper.limitMinutes) return '';
    var txt = '限时 ' + paper.limitMinutes + ' 分钟';
    var p = paper.limitPlan, k = p && p.known ? p.known : [];
    if (k.length === 1) {
      txt += '（' + k[0].set + ' · ' + (paper.limitCustom ? '自定义' : (k[0].official ? '官方' : '推算')) +
        ' ' + k[0].minutes + '′/' + k[0].totalQuestions + ' 题 × 本次 ' + paper.questions.length + ' 题）';
    } else if (k.length > 1) {
      txt += '（混合 ' + k.length + ' 份卷 · 平均 ' + (p.rateText || '') + ' × 本次 ' + paper.questions.length + ' 题）';
    }
    return txt;
  }
  function startPaperTimer(resume) {
    clearPaperTick();
    if (!paper || !paper.limitMinutes) return;
    var totalMs = paper.limitMinutes * 60000;
    if (!paper.deadline) paper.deadline = Date.now() + totalMs;
    paperTimer = { deadline: paper.deadline, totalMs: totalMs, warned: !!paper.timedOut, tick: null };
    var e = timerEls();
    if (!e.bar) return;
    e.bar.classList.remove('hidden', 'warn', 'over');
    e.bar.classList.toggle('over', !!paper.timedOut);
    document.body.classList.add('has-timer');
    e.info.textContent = paperLimitInfoText();
    e.info.title = e.info.textContent;
    tickPaperTimer();                                  // 立刻画一次，别等 0.5 秒
    paperTimer.tick = setInterval(tickPaperTimer, 500);
    if (paper.timedOut) { lockPaper(); showTimeUpDialog(); }
    else if (!resume) toast('限时 ' + paper.limitMinutes + ' 分钟 · 倒计时固定在屏幕底部，滚动不会消失');
  }
  function clearPaperTick() {
    if (paperTimer && paperTimer.tick) clearInterval(paperTimer.tick);
    if (paperTimer) paperTimer.tick = null;
  }
  function stopPaperTimer(keepBar) {
    clearPaperTick();
    paperTimer = null;
    if (keepBar) return;
    var e = timerEls();
    if (e.bar) { e.bar.classList.add('hidden'); e.bar.classList.remove('warn', 'over'); }
    document.body.classList.remove('has-timer');
  }
  function tickPaperTimer() {
    if (!paper || !paperTimer) return;
    var e = timerEls();
    if (!e.clock) return;
    var leftMs = paperTimer.deadline - Date.now();
    var left = Math.max(0, Math.round(leftMs / 1000));
    e.clock.textContent = Papers.formatMMSS(left);
    var used = Math.min(1, Math.max(0, 1 - leftMs / paperTimer.totalMs));
    if (e.prog) e.prog.style.width = (used * 100).toFixed(1) + '%';
    if (leftMs <= 0) { onPaperTimeUp(); return; }
    /* 剩余不足 10%：温和提醒（暖色 + 轻脉动 + 一句提示，不弹窗、不打断） */
    var warnAt = Math.max(paperTimer.totalMs * 0.1, 15000);
    if (!paperTimer.warned && leftMs <= warnAt) {
      paperTimer.warned = true;
      if (e.bar) e.bar.classList.add('warn');
      if (e.msg) e.msg.textContent = '还剩不到 10%，先看看有没有漏题～';
      toast('还剩 ' + Papers.formatMMSS(left) + '，别急，先检查有没有漏题');
    }
  }
  /* 时间到：自动停止作答（锁定 + 提示提交） */
  function onPaperTimeUp() {
    clearPaperTick();
    if (!paper || paper.graded) return;
    var first = !paper.timedOut;
    paper.timedOut = true;
    var e = timerEls();
    if (e.clock) e.clock.textContent = '00:00';
    if (e.prog) e.prog.style.width = '100%';
    if (e.bar) { e.bar.classList.remove('warn'); e.bar.classList.add('over'); }
    if (e.msg) e.msg.textContent = '时间到 · 已自动停止作答，请交卷';
    lockPaper();
    savePaperRun();
    showTimeUpDialog();
    if (first) toast('时间到，已停止作答');
  }
  function lockPaper() {
    var area = $('#paperArea');
    if (area) area.classList.add('paper-locked');
    var b = $('#btnSubmitPaper');
    if (b) { b.classList.add('primary'); b.textContent = '时间到 · 交卷判分'; }
  }
  function unlockPaperUI() {
    var area = $('#paperArea');
    if (area) area.classList.remove('paper-locked');
    var b = $('#btnSubmitPaper');
    if (b) { b.classList.remove('primary'); b.disabled = false; b.textContent = '交卷判分'; }
  }
  function showTimeUpDialog() {
    var m = $('#timeUpMask');
    if (!m || !paper || paper.graded) return;
    var t = $('#timeUpText');
    if (t) t.textContent = '本卷限时 ' + paper.limitMinutes + ' 分钟已用完，已自动停止作答（答案不能再修改）。已作答的部分会正常判分。';
    m.classList.remove('hidden');
  }
  function hideTimeUpDialog() { var m = $('#timeUpMask'); if (m) m.classList.add('hidden'); }

  /* ---------- 进行中的限时卷：落盘 → 刷新后续答 ----------
   * 只存「题序（模板 id + 变量取值）+ 答案 + 截止时刻」，题面重新实例化即可复现。
   * ★ 答案必须转成「与选项顺序无关」的形式再存：重新实例化会重新洗牌选项，
   *   直接存下标的话，恢复后学生选的那一项会被悄悄换成别的选项。 */
  function encodeAnswer(q, a) {
    if (!a) return null;
    var out = { raw: a.raw === undefined ? '' : a.raw, ok: a.ok, given: a.given, expected: a.expected };
    if (q.type === 'choice') {
      var idxs = Array.isArray(a.picked) ? a.picked : (a.picked === null || a.picked === undefined ? [] : [a.picked]);
      out.multi = Array.isArray(a.picked);
      out.picks = idxs.map(function (i) { return q.options[i]; });
    } else if (q.type === 'match') {
      out.linkKeys = (a.links || []).map(function (lk) {
        var L = (q.leftItems || [])[lk[0]], R = (q.rightItems || [])[lk[1]];
        return [L ? L.key : null, R ? R.key : null];
      });
    }
    return out;
  }
  function decodeAnswer(q, e) {
    if (!e) return null;
    var a = { raw: e.raw || '', ok: e.ok, given: e.given, expected: e.expected, picked: null };
    if (q.type === 'choice' && e.picks) {
      var idxs = e.picks.map(function (t) { return q.options.indexOf(t); })
        .filter(function (i) { return i >= 0; });
      a.picked = e.multi ? idxs : (idxs.length ? idxs[0] : null);
    } else if (q.type === 'match' && e.linkKeys) {
      a.links = e.linkKeys.map(function (pair) {
        var li = -1, ri = -1;
        (q.leftItems || []).forEach(function (it, i) { if (it.key === pair[0]) li = i; });
        (q.rightItems || []).forEach(function (it, j) { if (it.key === pair[1]) ri = j; });
        return [li, ri];
      }).filter(function (lk) { return lk[0] >= 0 && lk[1] >= 0; });
      a.picked = null;
    }
    return a;
  }
  function paperRunSnapshot() {
    if (!paper || paper.graded || !paper.limitMinutes) return null;
    var p = paper.limitPlan || {};
    return {
      v: 1,
      id: paper.id, createdAt: paper.createdAt, original: !!paper.original,
      limitMinutes: paper.limitMinutes, limitCustom: !!paper.limitCustom,
      limitPlan: {
        minutes: p.minutes || 0, picked: p.picked || 0, rate: p.rate || 0, rateText: p.rateText || '',
        fullMinutes: p.fullMinutes || 0, fullQuestions: p.fullQuestions || 0,
        custom: !!p.custom, estimated: !!p.estimated, official: !!p.official,
        scaled: !!p.scaled, extended: !!p.extended,
        known: (p.known || []).map(function (x) {
          return { set: x.set, minutes: x.minutes, totalQuestions: x.totalQuestions, official: !!x.official };
        })
      },
      deadline: paper.deadline || 0,
      timedOut: !!paper.timedOut,
      items: paper.questions.map(function (q) {
        return { tplId: q.tplId, vars: q.vars, lang: q.lang, original: !!q.original };
      }),
      answers: paper.questions.map(function (q) { return encodeAnswer(q, paper.answers[q.key]); }),
      marks: paper.marks || {}
    };
  }
  function savePaperRun() {
    try {
      var snap = paperRunSnapshot();
      if (snap) Store.savePaperRun(snap); else Store.clearPaperRun();
    } catch (e) { /* 落盘失败不影响答题 */ }
  }
  function scheduleSaveRun() {
    if (saveRunTimer) clearTimeout(saveRunTimer);
    saveRunTimer = setTimeout(savePaperRun, 800);
  }
  function abandonPaperRun() {
    stopPaperTimer();
    hideTimeUpDialog();
    try { Store.clearPaperRun(); } catch (e) {}
    paper = null;
    $('#paperArea').innerHTML = '';
    $('#btnPrintPaper').classList.add('hidden');
    $('#btnSubmitPaper').classList.add('hidden');
    unlockPaperUI();
  }
  /* 启动时：把上次没交卷的限时卷接回来（按原 deadline 继续，过期就锁卷等交卷） */
  function restorePaperRun() {
    var snap = null;
    try { snap = Store.paperRun(); } catch (e) { return false; }
    if (!snap || !snap.items || !snap.items.length) return false;
    var out = [];
    for (var i = 0; i < snap.items.length; i++) {
      var it = snap.items[i], tpl = Bank.byId(it.tplId);
      if (!tpl) { Store.clearPaperRun(); return false; }        // 题库变了：整份作废，绝不给半卷
      var q = it.original ? Generator.instantiateOriginal(tpl, it.lang) : Generator.instantiateWithVars(tpl, it.vars, it.lang);
      if (!q) { Store.clearPaperRun(); return false; }
      out.push(q);
    }
    var answers = {};
    out.forEach(function (q, i) {
      var a = decodeAnswer(q, snap.answers ? snap.answers[i] : null);
      if (a) answers[q.key] = a;
    });
    paper = {
      questions: out, answers: answers, marks: snap.marks || {}, graded: false,
      createdAt: snap.createdAt || Date.now(), id: snap.id || ('P' + Date.now()),
      original: !!snap.original, limitMinutes: snap.limitMinutes || 0, limitPlan: snap.limitPlan || null,
      limitCustom: !!snap.limitCustom, deadline: snap.deadline || 0, timedOut: !!snap.timedOut
    };
    renderPaper();
    $('#btnPrintPaper').classList.remove('hidden');
    $('#btnSubmitPaper').classList.remove('hidden');
    if (paper.timedOut) lockPaper();
    switchView('paper');
    if (paper.limitMinutes) {
      startPaperTimer(true);
      var leftSec = Math.round((paper.deadline - Date.now()) / 1000);
      toast(paper.timedOut
        ? '上次这份限时卷时间已用完 —— 答案已锁定，请交卷'
        : '已接回上次没交卷的限时卷，还剩 ' + Papers.formatMMSS(leftSec));
    }
    return true;
  }

  /* 模板的「原题语言」：带 {zh,en} 双语字段的（ICAS 真题）原题是英文，其余为中文原版 */
  function origLangOf(tpl) {
    var f = [tpl.stem, tpl.solution, tpl.hint];
    for (var i = 0; i < f.length; i++) {
      var x = f[i];
      if (x && typeof x === 'object' && !Array.isArray(x) && typeof x.en !== 'undefined') return 'en';
    }
    return 'zh';
  }
  /* 组卷语言：orig=跟随每道题的原题语言；zh/en=强制；random=每次随机 */
  function paperLangFor(tpl, mode) {
    if (mode === 'zh' || mode === 'en') return mode;
    if (mode === 'random') return null;
    return origLangOf(tpl);
  }

  /* 原题在卷子里的顺序：按 source 末尾的 Qn 排，和原卷题号一致 */
  function origNoOf(tpl) {
    var m = /Q\s*(\d+)/i.exec(tpl.source || '');
    return m ? +m[1] : 999;
  }

  /* 「优先没做过的」稳定分区：progress 里没有记录或 seen=0 都算没做过。
     只换顺序、不删题——新题不够时用做过的题自然补足，不会凑不满题量。
     组内顺序保持不变：调用方先 shuffle 过，就仍然是随机的；原题模式已按题号排好，组内仍按题号。 */
  function preferUnseenFirst(list, progress, idOf) {
    var fresh = [], old = [];
    if (!idOf) idOf = function (x) { return x; };
    (list || []).forEach(function (x) {
      var st = progress[idOf(x)];
      (st && st.seen ? old : fresh).push(x);
    });
    return fresh.concat(old);
  }

  function genPaper() {
    /* 上一份限时卷还没交卷就再生成：先问清楚（否则限时卷会被静默作废） */
    if (paper && !paper.graded && paper.limitMinutes) {
      var leftSec = Math.max(0, Math.round((paper.deadline - Date.now()) / 1000));
      if (!confirm('上一份限时卷还没交卷' + (leftSec > 0 ? '（还剩 ' + Papers.formatMMSS(leftSec) + '）' : '（时间已用完）') +
        '。\n\n重新生成会作废它，确定吗？')) return;
      abandonPaperRun();
    }
    var size = Math.max(1, Math.min(60, +$('#ppSize').value || 10));
    var langMode = ($('#ppLang') && $('#ppLang').value) || 'orig';
    var origMode = !!($('#ppOriginal') && $('#ppOriginal').checked);
    var preferNew = !!($('#ppPreferNew') && $('#ppPreferNew').checked);
    var scope = $('#ppScope').value, sub = $('#ppSubject').value, topic = $('#ppTopic').value;
    var all = Bank.all().filter(function (t) { return !sub || (t.subject || '') === sub; });
    if (origMode) all = all.filter(function (t) { return t.original; });   // 原题模式：只出已录入原题数值的真题
    var ids = all.map(function (t) { return t.id; });
    var p = Store.progress(), w = Store.wrong().map(function (x) { return x.id; });
    // 错题组卷：每次不得少于 10 道；错题本题数不够时用同型变式充数
    var effectiveSize = (scope === 'wrong') ? Math.max(size, 10) : size;

    if (scope === 'wrong') ids = w.filter(function (id) { return ids.indexOf(id) >= 0; });
    else if (scope === 'topic') ids = all.filter(function (t) { return (t.topic || '') === topic; }).map(function (t) { return t.id; });
    else if (scope === 'unmastered') ids = ids.filter(function (id) { return !p[id] || !p[id].mastered; });
    else if (scope === 'new') ids = SRS.newIds(ids);
    if (topic && scope !== 'topic') ids = ids.filter(function (id) { var t = Bank.byId(id); return t && (t.topic || '') === topic; });

    // 错题本为空时，用「未掌握题型」凑满，保证错题组卷始终可用（仍计入统计）
    if (scope === 'wrong' && !ids.length) {
      ids = all.filter(function (t) { var s = p[t.id]; return !s || !s.seen || !s.mastered; }).map(function (t) { return t.id; });
      toast('错题本为空，已用「未掌握题型」凑满 10 题组卷');
    }

    var srcs = checkedSources('#ppSources');
    if (srcs.length) ids = ids.filter(function (id) { var t = Bank.byId(id); return t && srcs.indexOf(sourceSetOf(t)) >= 0; });

    if (!ids.length) {
      toast(origMode ? '该来源没有录入原题数值（目前仅 ICAS 2021 / 2022 真卷支持「原题」）' : '该条件下没有题目');
      return;
    }

    var picked = [], sigs = {};
    if (origMode) {
      /* 原题：每个模板固定一题，按原卷题号排序取前 effectiveSize 题，不抽数、不洗牌 */
      var tpls = ids.map(function (id) { return Bank.byId(id); }).filter(function (t) { return !!t; });
      tpls.sort(function (a, b) { return origNoOf(a) - origNoOf(b); });
      if (preferNew) tpls = preferUnseenFirst(tpls, p, function (t) { return t.id; });
      for (var k = 0; k < tpls.length && picked.length < effectiveSize; k++) {
        Generator.preferLang = paperLangFor(tpls[k], langMode);
        var q = Generator.instantiate(tpls[k], null, { original: true });
        if (!q) continue;
        if (picked.some(function (x) { return x.tplId === q.tplId; })) continue;
        picked.push(q);
      }
    } else {
      shuffle(ids);
      if (preferNew) ids = preferUnseenFirst(ids, p);
      /* 第一遍：在错题题型间循环，抽不重复数值的变式，直到凑满 effectiveSize */
      var guard = 0;
      for (var i = 0; (i < effectiveSize * 3 || picked.length < effectiveSize) && guard < effectiveSize * 12 && picked.length < effectiveSize; i++, guard++) {
        var id = ids[i % ids.length];
        var tpl = Bank.byId(id); if (!tpl) continue;
        Generator.preferLang = paperLangFor(tpl, langMode);
        var q2 = Generator.instantiate(tpl, { count: sigs });
        if (!q2) continue;
        if (picked.some(function (x) { return x.sig === q2.sig; })) continue;
        sigs[q2.sig] = 1;
        picked.push(q2);
      }
      /* 第二遍兜底：个别模板变式极少抽不够时，放宽「数值不重复」限制，保证达到题量 */
      var j = 0;
      while (picked.length < effectiveSize && j < effectiveSize * 4) {
        var id2 = ids[j % ids.length]; j++;
        var tpl2 = Bank.byId(id2); if (!tpl2) continue;
        Generator.preferLang = paperLangFor(tpl2, langMode);
        var q3 = Generator.instantiate(tpl2, null);
        if (q3) picked.push(q3);
      }
    }
    Generator.preferLang = null;   // 复位，避免影响练习模式的随机语言
    if (!picked.length) { toast(origMode ? '原题数值缺失，无法出题' : '生成失败，请检查题库模板'); return; }

    var lim = paperLimitMinutesFor(picked);
    paper = {
      questions: picked, answers: {}, marks: {}, graded: false, createdAt: Date.now(),
      id: 'P' + Date.now(), original: origMode, preferNew: preferNew,
      limitMinutes: lim.minutes, limitPlan: lim.plan, limitCustom: lim.custom,
      deadline: lim.minutes ? Date.now() + lim.minutes * 60000 : 0, timedOut: false
    };
    renderPaper();
    $('#btnPrintPaper').classList.remove('hidden');
    $('#btnSubmitPaper').classList.remove('hidden');
    unlockPaperUI();
    if (lim.minutes) { startPaperTimer(false); savePaperRun(); }
    else { stopPaperTimer(); try { Store.clearPaperRun(); } catch (e) {} }
  }

  function renderPaper() {
    var h = '<div class="card"><div class="row"><h2 style="margin:0">卷子 · ' + paper.questions.length + ' 题' +
      (paper.original ? ' <span class="pill new">原题</span>' : '') +
      (paper.preferNew ? ' <span class="pill new">优先新题</span>' : '') + '</h2>' +
      (paper.limitMinutes ? '<span class="pill ' + (paper.timedOut && !paper.graded ? 'wrong' : 'new') + '">⏱ 限时 ' + paper.limitMinutes + ' 分钟' +
        (paper.limitCustom ? '·自定义' : '') + '</span>' : '') +
      '<span class="spacer"></span><span class="small muted">' + fmtDate(paper.createdAt) + ' 生成</span></div>';
    if (paper.timedOut && !paper.graded) {
      h += '<p class="small" style="margin:10px 0 0;padding:8px 12px;border-radius:10px;background:var(--bad-soft);color:var(--bad)">' +
        '⏱ 时间到，已自动停止作答（答案已锁定）—— 点「交卷判分」看结果。</p>';
    } else if (paper.limitMinutes && paper.limitPlan && paper.limitPlan.minutes) {
      h += '<p class="small muted" style="margin:8px 0 0">' + esc(Papers.explain(paper.limitPlan)) + '</p>';
    }
    if (paper.graded) {
      var ok = paper.questions.filter(function (q) { return paper.answers[q.key] && paper.answers[q.key].ok; }).length;
      h += '<div class="grid" style="margin:12px 0">' + stat(Math.round(ok / paper.questions.length * 100), '得分') +
        stat(ok + '/' + paper.questions.length, '答对') + '</div>';
    }
    h += '<hr style="border:none;border-top:1px solid var(--border);margin:12px 0">';

    paper.questions.forEach(function (q, i) {
      var a = paper.answers[q.key];
      var marked = paper.marks[q.key];
      h += '<div class="paper-q' + (marked ? ' marked' : '') + '" data-key="' + q.key + '"><div><span class="no">' + (i + 1) + '.</span>' +
        q.stemHtml +
        (q.unit ? ' <span class="unit">（' + esc(q.unit) + '）</span>' : '') +
        '<span class="print-only"> ______________________</span>' +
        (paper.graded ? '' : '<button type="button" class="markbtn' + (marked ? ' on' : '') + '" data-q="' + q.key + '">' + (marked ? '🔖 已标记' : '🔖 标记') + '</button>') +
        '</div>' +
        (q.diagramSvg ? '<div class="diagram-wrap">' + q.diagramSvg + '</div>' : '') +
        (q.tpl.image ? '<div class="paper-img"><img src="' + esc(q.tpl.image) + '" alt="原题图"></div>' : '');
      if (q.type === 'choice') {
        h += '<div class="opts" style="margin-top:8px">' + q.options.map(function (o, k) {
          var cls = 'opt';
          if (paper.graded) {
            var ci = q.correctIndex;
            var isC = Array.isArray(ci) ? ci.indexOf(k) >= 0 : ci === k;
            var isS = a && a.picked !== null && a.picked !== undefined && (Array.isArray(a.picked) ? a.picked.indexOf(k) >= 0 : a.picked === k);
            if (isC) cls += ' correct'; else if (isS) cls += ' wrongsel';
          } else if (a && a.picked !== null && a.picked !== undefined && (Array.isArray(a.picked) ? a.picked.indexOf(k) >= 0 : a.picked === k)) cls += ' sel';
          var g = (q.optionsSvg && q.optionsSvg[k]) ? '<span class="opt-svg">' + q.optionsSvg[k] + '</span>' : '';
          return '<div class="' + cls + '" data-q="' + q.key + '" data-i="' + k + '"><span class="k">' + optLetter(k) + '</span>' + (o ? '<span>' + o + '</span>' : '') + g + '</div>';
        }).join('') + '</div>';
      } else if (q.type === 'match') {
        h += matchWidgetHtml(q, q.key);
        if (!paper.graded) h += '<div class="small muted" style="margin:4px 0 8px">先点左边一个钟面，再点右边对应的电子钟。</div>';
        else h += '<div class="row" style="margin-top:6px"><span class="pill ' + (a && a.ok ? 'ok' : 'wrong') + '">' + (a && a.ok ? '✓ 配对全对' : '✗ 有连线不对，绿线=正确连法') + '</span></div>';
      } else {
        var val = a && a.raw !== undefined ? a.raw : '';
        h += '<div class="answer-box" style="margin-top:8px">' +
          '<input type="text" class="pinput" data-q="' + q.key + '" value="' + esc(val) + '" placeholder="答案" style="max-width:200px">' +
          (paper.graded ? '<span class="pill ' + (a && a.ok ? 'ok' : 'wrong') + '">' + (a && a.ok ? '✓' : '✗ 正确答案 ' + esc(q.display)) + '</span>' : '') +
          '</div>';
      }
      if (paper.graded && a && !a.ok && q.solutionHtml) h += '<div class="solution">' + q.solutionHtml + '</div>';
      /* 每题下方：反馈题目按钮 + 内联输入框（事件委托在 wirePaperBugFeedback） */
      h += '<div class="qbug"><button type="button" class="bugbtn">⚠ 反馈题目</button>' +
        '<div class="bugbox hidden"><textarea class="bugta" placeholder="请描述这道题的问题（可选），比如答案算错、图看不清、选项有歧义…"></textarea>' +
        '<div class="row"><button type="button" class="btn sm bugsend">发送反馈</button><button type="button" class="btn sm bugcancel">取消</button></div></div></div>';
      h += '</div>';
    });
    h += '</div>';
    $('#paperArea').innerHTML = h;

    $$('#paperArea .opt').forEach(function (el) {
      el.addEventListener('click', function () {
        if (paper.graded || paper.timedOut) return;
        var key = el.dataset.q, i = +el.dataset.i;
        var q = paper.questions.filter(function (x) { return x.key === key; })[0];
        var cur = paper.answers[key] || { picked: null, raw: '' };
        if (Array.isArray(q.correctIndex)) {
          cur.picked = cur.picked || [];
          var p = cur.picked.indexOf(i);
          if (p >= 0) cur.picked.splice(p, 1); else cur.picked.push(i);
        } else cur.picked = i;
        paper.answers[key] = cur;
        renderPaper();
        scheduleSaveRun();
      });
    });
    $$('#paperArea .pinput').forEach(function (el) {
      el.addEventListener('input', function () {
        var key = el.dataset.q;
        paper.answers[key] = paper.answers[key] || { picked: null, raw: '' };
        paper.answers[key].raw = el.value;
        scheduleSaveRun();
      });
    });
    $$('#paperArea .markbtn').forEach(function (el) {
      el.addEventListener('click', function () {
        if (paper.graded || paper.timedOut) return;
        var key = el.dataset.q;
        paper.marks[key] = !paper.marks[key];
        var qDiv = el.closest('.paper-q');
        if (qDiv) qDiv.classList.toggle('marked', paper.marks[key]);
        el.classList.toggle('on', paper.marks[key]);
        el.textContent = paper.marks[key] ? '🔖 已标记' : '🔖 标记';
        updateMarkCount();
        scheduleSaveRun();
      });
    });
    $$('#paperArea .match-wrap').forEach(function (mw) {
      var key = mw.dataset.qkey;
      var q = paper.questions.filter(function (x) { return x.key === key; })[0];
      if (!q) return;
      setupMatch(mw, q,
        function () { return (paper.answers[key] || {}).links || []; },
        function (l) { paper.answers[key] = paper.answers[key] || {}; paper.answers[key].links = l; scheduleSaveRun(); },
        { locked: paper.graded || paper.timedOut, correctLinks: (paper.graded || paper.timedOut) ? computeCorrectLinks(q) : null });
    });
    updateMarkCount();
  }

  function updateMarkCount() {
    var n = paper && paper.marks ? Object.keys(paper.marks).filter(function (k) { return paper.marks[k]; }).length : 0;
    var el = $('#paperMarkInfo');
    if (el) el.textContent = n ? ('🔖 已标记 ' + n + ' 题') : '';
  }

  /* 交卷前确认学生已填真实姓名：未填则提示并允许当场补填，但不强制阻止交卷 */
  function ensureStudentName() {
    if (Store.currentHasRealName()) return;
    var cur = Store.current();
    var curName = cur.name || '未命名';
    if (confirm('提示：当前学生还没有填写真实姓名（显示「' + curName + '」）。\n\n点「确定」先填姓名，点「取消」跳过（后面仍会再确认一次交卷）。')) {
      var n = prompt('请输入学生姓名', '');
      if (n && n.trim()) {
        Store.renameProfile(cur.id, n.trim());
        updateWho();
        renderStudentList();
      }
    }
  }

  /* 一题是否算「已作答」——和 grader 的入参口径一致 */
  function paperAnswerDone(q, a) {
    if (q.type === 'choice') return !!(a && a.picked !== null && a.picked !== undefined);
    if (q.type === 'match') return !!(a && a.links && a.links.length);
    return !!(a && a.raw !== undefined && String(a.raw).trim() !== '');
  }
  function shortNums(list) {
    var s = list.slice(0, 20).join('、');
    return list.length > 20 ? s + '…（共 ' + list.length + ' 题）' : s;
  }
  /* 交卷前统一确认：未作答和标记题一次说清，别让学生稀里糊涂交了 */
  function paperConfirmText(p) {
    var qs = p.questions || [], answers = p.answers || {};
    var unanswered = [], marked = [];
    qs.forEach(function (q, i) {
      if (!paperAnswerDone(q, answers[q.key])) unanswered.push(i + 1);
      if (p.marks && p.marks[q.key]) marked.push(i + 1);
    });
    var msg = '本卷共 ' + qs.length + ' 题，已作答 ' + (qs.length - unanswered.length) + ' 题';
    msg += unanswered.length ? '，还有 ' + unanswered.length + ' 题没作答（第 ' + shortNums(unanswered) + ' 题）。' : '，全部作答完毕。';
    if (marked.length) msg += '\n你标记了 ' + marked.length + ' 题（第 ' + shortNums(marked) + ' 题），可以先回去检查。';
    msg += '\n\n交卷后答案不能再改，确定交卷吗？\n（点「取消」返回检查）';
    return msg;
  }

  function submitPaper(opts) {
    opts = opts || {};
    if (!paper || paper.graded || paper.submitting) return;
    /* 同一份卷子已在另一个标签页交过：直接拦住，避免重复判分 / 重复发信 */
    if (wasMailed(paper.id)) {
      paper.graded = true;
      stopPaperTimer();
      unlockPaperUI();
      var bb = $('#btnSubmitPaper'); if (bb) { bb.disabled = true; bb.textContent = '已交卷'; }
      toast('这份卷子已在另一个窗口交过，不能重复交卷');
      return;
    }
    /* 时间到弹层本身就是确认，不再二次询问；其余入口一律先确认。
       ★ 确认通过后才置 submitting —— 取消时不能把交卷按钮永久锁死。 */
    if (!opts.fromTimeout) {
      ensureStudentName();
      if (!confirm(paperConfirmText(paper))) {
        var markedKeys = Object.keys(paper.marks || {}).filter(function (k) { return paper.marks[k]; });
        if (markedKeys.length) {
          var idxByKey = {};
          paper.questions.forEach(function (q, i) { idxByKey[q.key] = i; });
          var firstIdx = Math.min.apply(null, markedKeys.map(function (k) { return idxByKey[k]; }));
          var firstQ = paper.questions[firstIdx];
          var elq = document.querySelector('.paper-q[data-key="' + firstQ.key + '"]');
          if (elq) {
            elq.scrollIntoView({ behavior: 'smooth', block: 'center' });
            elq.classList.add('flash');
            setTimeout(function () { elq.classList.remove('flash'); }, 1200);
          }
        }
        return; // 不交卷，回去检查
      }
    }
    paper.submitting = true;
    paper.questions.forEach(function (q) {
      var a = paper.answers[q.key];
      var input = q.type === 'match' ? (a ? a.links : []) : (q.type === 'choice' ? (a ? a.picked : null) : (a ? a.raw : ''));
      var res = Grader.grade(q, input);
      paper.answers[q.key] = { picked: a ? a.picked : null, raw: a ? a.raw : '', links: a ? a.links : [], ok: res.ok, given: res.given, expected: res.expected };
      SRS.record(q.tplId, res.ok, { given: res.given, expected: res.expected, stem: q.stemText, vars: q.vars, lang: q.lang });
      Store.pushHistory({ ts: Date.now(), tid: q.tplId, ok: res.ok, given: res.given, expected: res.expected,
        stem: q.stemText, stemHtml: q.stemHtml || '', vars: q.vars || null, lang: q.lang || '',
        topic: q.tpl.topic || '', mode: 'paper' });
    });
    paper.graded = true;
    paper.submitting = false;
    paper.timedOut = false;
    hideTimeUpDialog();
    stopPaperTimer();                              // 交卷即收表，底栏消失
    try { Store.clearPaperRun(); } catch (e) {}
    unlockPaperUI();
    Store.savePaper({ id: paper.id, createdAt: paper.createdAt, size: paper.questions.length, score: 0 });
    renderPaper();
    var sb = $('#btnSubmitPaper');                  // 交完锁死按钮，别让学生以为还能再交
    if (sb) { sb.disabled = true; sb.textContent = '✓ 已交卷'; }
    autoMailReport('试卷', paperSummaryText(paper), paper.id);
    toast('已交卷');
    window.scrollTo(0, 0);
  }

  /* ---------------- 错题本 ---------------- */
  /* 从错题本一键组卷（≥10 题，错题不够用同型变式充数；计入统计） */
  function genWrongPaper() {
    $('#ppScope').value = 'wrong';
    var el = $('#ppSize'); if (el) el.value = Math.max(10, +el.value || 10);
    switchView('paper');
    genPaper();
  }

  /* 还原某条"当时错的原题"：有保存的 vars 就精确还原；
     旧数据没存 vars 时退而生成同类一道新变式，至少把配图和选项亮出来（仿题库管理"变式示例"）
     语言一律按「原题语言」（英文原卷 en / 中文原版 zh），与题库管理、试卷原题模式一致：
     不能沿用 inst.lang（那是当时练习时随机抽中的语言），否则同一道错题会中英随机跳 */
  function restoreOrFresh(tpl, inst) {
    var lang = origLangOf(tpl);
    if (inst && inst.vars) {
      try { var q = Generator.instantiateWithVars(tpl, inst.vars, lang); if (q) return { q: q, restored: true }; } catch (e) {}
    }
    try { var f = Generator.instantiate(tpl, null, { lang: lang }); if (f) return { q: f, restored: false }; } catch (e) {}
    return { q: null, restored: false };
  }

  function renderWrong() {
    var w = Store.wrong();
    if (!w.length) {
      $('#wrongList').innerHTML = '<p class="muted">错题本是空的 —— 保持住 👍</p>' +
        '<div class="row" style="margin-top:12px"><button class="btn" id="btnWrongPaperEmpty">📝 生成错题卷（用未掌握题型凑满 10 题）</button></div>';
      var be = $('#btnWrongPaperEmpty');
      if (be) be.addEventListener('click', genWrongPaper);
      return;
    }
    w.sort(function (a, b) { return (b.lastTs || 0) - (a.lastTs || 0); });
    $('#wrongList').innerHTML = w.map(function (x) {
      var tpl = Bank.byId(x.id);
      if (!tpl) return '';
      // instances 最新在末尾；旧数据没有 instances，退化成单条 lastStem 记录
      var insts = (x.instances && x.instances.length)
        ? x.instances
        : (x.lastStem ? [{ ts: x.lastTs, given: x.lastGiven, expected: x.lastExpected, lastStem: x.lastStem }] : []);
      // 即使没有任何「当时原题」记录（例如从云端 pull 下来的紧凑错题），也保留整张题卡，
      // 用同类新变式兜底，绝不整卡丢弃（否则统计有 7 条、列表却空白）
      var last = insts.length ? insts[insts.length - 1] : null;
      var prev = insts.length ? insts.slice(0, -1) : [];
      var qno = tplQNo(tpl);
      var badge = qno != null
        ? '<span class="bk-no" title="' + esc(sourceSetOf(tpl)) + ' · 第 ' + qno + ' 题">Q' + qno + '</span>'
        : '<span class="bk-no bk-nox" title="示例模板">—</span>';
      var head = '<header class="bk-head">' + badge +
        '<span class="bk-topic">' + esc(tpl.subject || '') + ' · ' + esc(tpl.topic || '') + '</span>' +
        (tpl.title ? '<span class="bk-title">' + esc(tpl.title) + '</span>' : '') +
        '<span class="bk-meta">最近错 ' + fmtDate(x.lastTs) + '</span>' +
        '<span class="bk-state"><span class="pill wrong">待清 ' + x.need + ' 次</span>' +
        '<span class="pill">错 ' + x.times + ' 次</span></span></header>';
      // 直接显示最近错的原题（仿题库管理题卡：题干+图+选项+答案+解析）；无原题数值则显示同类新变式
      var rl = restoreOrFresh(tpl, last);
      var lastLabel;
      if (last) {
        lastLabel = (rl.restored ? '最近错的原题' : '同类题型示例（原题数值未保存）') + ' · ' + fmtDate(last.ts) +
          ' ｜ 你写 ' + esc(last.given || '—') + '，正确 ' + esc(last.expected || '—');
      } else {
        lastLabel = '同步错题 · 原题数值未随同步保存 · ' + fmtDate(x.lastTs) + ' ｜ 换组数字重练即可清零';
      }
      var lastBlock = rl.q ? variantHtml(rl.q, lastLabel)
        : '<p class="small">' + (last && last.lastStem ? esc(last.lastStem) : '（这道题已无法还原，原题数据缺失）') + '</p>';
      // 说明：累计错答次数 vs 可还原的历史版本数。更早的作答（"记录原题数值"功能上线前）没有存下来，
      // 所以有些题显示"错 N 次"却没有「浏览之前错误版本」可点 —— 用一行小字讲清楚，避免困惑。
      var missNote = '';
      var totalWrong = x.times || 0, recorded = insts.length;
      if (totalWrong > recorded) {
        var miss = totalWrong - recorded;
        missNote = '<p class="small muted" style="margin:6px 0 0">共错 ' + totalWrong + ' 次，其中 ' + miss +
          ' 次没保存当时题目（更早的作答），无法还原' +
          (recorded ? '；下面只列出可还原的版本。' : '，下面用同类新变式代替。') + '</p>';
      }
      // 浏览之前错误版本
      var prevBlock = '';
      if (prev.length) {
        prevBlock = '<details class="bk-tpl wrong-prev"><summary>浏览之前错误版本（' + prev.length + ' 个）</summary>' +
          '<div class="bk-tplbody">' + prev.map(function (inst, i) {
            var rp = restoreOrFresh(tpl, inst);
            var label = '第 ' + (prev.length - i) + ' 次错 · ' + fmtDate(inst.ts) +
              (rp.restored ? '' : '（数值未保存）') +
              ' ｜ 你写 ' + esc(inst.given || '—') + '，正确 ' + esc(inst.expected || '—');
            return '<div class="wrong-prev-item">' + (rp.q ? variantHtml(rp.q, label)
              : '<p class="small">' + esc(inst.lastStem || '（已无法还原）') + '</p>') + '</div>';
          }).join('') + '</div></details>';
      }
      return '<article class="bk-card wrong-card" id="wk-' + esc(x.id) + '">' +
        head +
        '<div class="bk-var">' + lastBlock + '</div>' +
        missNote +
        prevBlock +
        '<div class="row bk-actions">' +
          '<button class="btn sm primary" data-redo="' + esc(x.id) + '">换组数字重练</button>' +
          '<span class="spacer"></span>' +
          '<code class="small muted">' + esc(x.id) + '</code>' +
        '</div></article>';
    }).join('');
    $$('#wrongList [data-redo]').forEach(function (b) {
      b.addEventListener('click', function () {
        switchView('practice');
        startSession('topic', null);
        // 直接进入该题型单题重练（计入统计）
        session = { mode: 'topic', queue: [{ id: b.dataset.redo, reason: 'wrong' }], idx: 0, results: [], sigCount: {}, startedAt: Date.now() };
        $('#pStart').classList.add('hidden'); $('#pResult').classList.add('hidden'); $('#pQuiz').classList.remove('hidden');
        nextQuestion();
      });
    });
  }

  /* ---------------- 掌握度 ---------------- */
  function renderStats() {
    var s = SRS.stats();
    $('#sStats').innerHTML = [
      stat(s.mastered + '/' + s.total, '已掌握 / 总题型'),
      stat(s.rate + '%', '题库掌握率'),
      stat(s.wrong, '待清错题'),
      stat(s.accuracy + '%', '总正确率'),
      stat(s.attempts, '累计作答'),
      stat(s.recent7 + ' / ' + s.recent7acc + '%', '近 7 天 / 正确率')
    ].join('');

    var topics = SRS.byTopic();
    $('#sTopics').innerHTML = '<table class="tbl"><thead><tr><th>知识点</th><th>掌握</th><th style="width:140px">进度</th><th>正确率</th></tr></thead><tbody>' +
      topics.map(function (t) {
        var pct = t.total ? Math.round(t.mastered / t.total * 100) : 0;
        var acc = (t.ok + t.bad) ? Math.round(t.ok / (t.ok + t.bad) * 100) : 0;
        return '<tr><td>' + esc(t.topic) + '</td><td>' + t.mastered + '/' + t.total + '</td>' +
          '<td><div class="bar"><i style="width:' + pct + '%"></i></div></td>' +
          '<td>' + (t.ok + t.bad ? acc + '%' : '—') + '</td></tr>';
      }).join('') + '</tbody></table>';

    var h = Store.history().slice(-60).reverse();
    $('#sHistory').innerHTML = h.length ? '<table class="tbl"><thead><tr><th>时间</th><th>题目</th><th>结果</th></tr></thead><tbody>' +
      h.map(function (x) {
        return '<tr><td class="small muted">' + fmtDate(x.ts) + '</td><td class="small">' + esc(x.stem || '') +
          (x.ok ? '' : '<br><span class="small">写 ' + esc(x.given) + '，应 ' + esc(x.expected) + '</span>') + '</td>' +
          '<td><span class="pill ' + (x.ok ? 'ok' : 'wrong') + '">' + (x.ok ? '对' : '错') + '</span></td></tr>';
      }).join('') + '</tbody></table>' : '<p class="muted">还没有作答记录。</p>';
  }

  /* ---------------- 题库管理 ---------------- */
  function renderBankSources() {
    var seen = {}, list = [];
    Bank.all().forEach(function (t) { var s = sourceSetOf(t); if (!seen[s]) { seen[s] = 1; list.push(s); } });
    list.sort();
    var box = $('#bankSrcBox');
    var sig = list.join('');
    if (box.dataset.sig === sig) return; // 来源集合没变，保留已勾选状态
    var prev = {};
    Array.prototype.forEach.call(box.querySelectorAll('input'), function (c) { if (c.checked) prev[c.value] = 1; });
    box.innerHTML = list.map(function (s) {
      return '<label class="srcitem"><input type="checkbox" value="' + esc(s) + '"' + (prev[s] ? ' checked' : '') + '> ' + esc(s) + '</label>';
    }).join('');
    box.dataset.sig = sig;
    $('#bankSrcCount').textContent = list.length + ' 个来源';
  }
  // 模板的题干（未代入变量时）：stem 可能是 {zh,en}，直接 String(对象) 会得到 [object Object]
  function tplStemText(t) {
    var s = t && t.stem;
    if (s && typeof s === 'object' && !Array.isArray(s)) s = s.zh || s.en || '';
    return String(s || '');
  }
  /* 题号：模板 id 尾号就是原卷题号，用于「题库管理」列表里直接标出 Q 几，
     方便对照「请你复验 Q9 / Q13 / Q20…」这类指名。
       · SEAMO 一批：seamo25a-q07 → 7
       · ICAS 两批：icas21y2m-09 → 9；icas22y2m-13a / 13b 是同一题的两个变体 → 都取 13
       · MMB1 三套：mm1t1-07 / mm1t2-40 / mm1t3-01 → 7 / 40 / 1（无 q 前缀，需单独匹配）
     示例模板（m6-frac-add 之类）没有原卷题号，返回 null（列表里不显示徽标）。
     ★ 新增卷次时必须同步扩这里的正则，否则整批题卡都没有 Q 号徽标。 */
  function tplQNo(t) {
    if (!t || !t.id) return null;
    var id = String(t.id);
    var m = id.match(/-q(\d+)/i)          // seamo25a-q07 / xxx-q12
      || id.match(/^icas\d{2}y2m-(\d+)/)  // icas21y2m-09 / icas22y2m-13a
      || id.match(/^mm\d+t\d+-(\d+)/i)    // mm1t1-07 / mm1t2-40 / mm1t3-01
      || id.match(/^y2wq-(\d+)/i);        // y2wq-01 / y2wq-16（year2 数学错题集锦）
    return m ? parseInt(m[1], 10) : null;
  }
  /* ---------------- 题库管理：题卡渲染（仿 papers/*.html 整卷归档页的表现方式） ----------------
     原来的做法是「左原题截图 / 右一句题干 + 最多把选项图列出来」，看不出题目到底长什么样；
     现在每道题渲染成一张完整题卡：题号徽标 + 知识点 + 来源/难度/掌握状态 + 题干 + 自绘简化图
     + 选项网格（正确项打钩）+ 折叠解析，并保留「再出 3 例」按钮（可重复点，不重复出）。 */
  /* ★ 选项字母：不能写死 'ABCDEFGH'。十二生肖题（mm1t1-16）有 12 个选项，
     写死会从第 9 项起显示 undefined。这里按序号生成 A..Z，超出后 AA AB AC… */
  function optLetter(i) {
    i = Math.floor(+i);
    if (!(i >= 0) || !isFinite(i)) return '';
    var s = '';
    i += 1;
    while (i > 0) { var r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); }
    return s;
  }
  var LETTERS = (function () { var a = []; for (var i = 0; i < 26; i++) a.push(optLetter(i)); return a; })();
  function letterAt(i) { return optLetter(i); }

  function stemLangHtml(t) {
    var s = t && t.stem;
    if (s && typeof s === 'object' && !Array.isArray(s)) {
      var h = '';
      if (s.en) h += '<p class="bk-stem"><span class="bk-tag">EN</span>' + esc(String(s.en)) + '</p>';
      if (s.zh) h += '<p class="bk-stem bk-zh">' + esc(String(s.zh)) + '</p>';
      return h || '<p class="bk-stem muted">（模板没有题干）</p>';
    }
    return '<p class="bk-stem">' + esc(String(s || '')) + '</p>';
  }

  /* 把一道「实例化后的变式」画成归档页那样的题卡主体。q 为 null 表示生成失败。
     外层套 .bk-v，这样「再出 3 例」追加的多例彼此之间有虚线分隔。 */
  function variantHtml(q, label) {
    if (!q) return '<section class="bk-v"><p class="bk-flag">⚠ 这个模板暂时生成不出变式，请检查 vars 范围与 constraints 是否过紧。</p></section>';
    var h = '';
    if (label) h += '<div class="bk-varhead">' + esc(label) + '</div>';
    h += '<p class="bk-stem">' + q.stemHtml + '</p>';
    if (q.diagramSvg) h += '<figure class="bk-fig">' + q.diagramSvg + '</figure>';
    var ansTxt;
    if (q.type === 'choice' && q.options && q.options.length) {
      var ci = q.correctIndex;
      var idxs = Array.isArray(ci) ? ci : [ci];
      var isHit = Array.isArray(ci)
        ? function (i) { return ci.indexOf(i) >= 0; }
        : function (i) { return i === ci; };
      var hasSvg = !!(q.optionsSvg && q.optionsSvg.length);
      /* 图形选项题的 options 往往是「甲/乙/丙…」这类占位标签，直接显示会与左侧字母重复、添乱，
         所以碰上是单个占位字符就藏起来；有实义文字（数字、短语）照常显示。 */
      var isPlaceholder = function (s) { return /^[A-E甲乙丙丁戊]$/.test(s); };
      if (hasSvg) h += '<p class="bk-flag">选项本身是图形（已按图形选项渲染，正确项打钩）。</p>';
      h += '<div class="bk-opts' + (hasSvg ? ' bk-opts-svg' : '') + '">' + q.options.map(function (o, i) {
        var svg = (q.optionsSvg && q.optionsSvg[i]) ? '<span class="bk-optsvg">' + q.optionsSvg[i] + '</span>' : '';
        var txt = String(o == null ? '' : o).trim();
        var showTxt = txt && !(hasSvg && isPlaceholder(txt));
        return '<div class="bk-opt' + (isHit(i) ? ' hit' : '') + '"><b>' + LETTERS[i] + '</b>' +
          (showTxt ? '<span class="bk-optxt">' + esc(txt) + '</span>' : '') + svg +
          (isHit(i) ? '<span class="bk-tick">✓</span>' : '') + '</div>';
      }).join('') + '</div>';
      // 答案写「选项字母」——图形选项题的 display 只是占位标签文字，会与打钩的字母对不上
      var realTxt = idxs.map(function (i) { return String(q.options[i] == null ? '' : q.options[i]).trim(); })
        .filter(function (s) { return s && !isPlaceholder(s); });
      ansTxt = idxs.map(function (i) { return LETTERS[i]; }).join('、') +
        (realTxt.length ? '（' + esc(realTxt.join('、')) + '）' : '');
      if (Array.isArray(ci)) h += '<p class="small muted">本题为多选，正确项：' + ansTxt + '</p>';
    } else {
      ansTxt = esc(String(q.display)) + (q.unit ? ' ' + esc(String(q.unit)) : '');
      if (q.type === 'match') {
        h += '<div class="bk-match">' +
          '<div class="bk-matchcol"><div class="bk-matchh">左</div>' + (q.leftItems || []).map(function (it) {
            return '<div class="bk-matchitem">' + (it.svg || '') + '<span>' + esc(String(it.key == null ? '' : it.key)) + '</span></div>';
          }).join('') + '</div>' +
          '<div class="bk-matchcol"><div class="bk-matchh">右</div>' + (q.rightItems || []).map(function (it) {
            return '<div class="bk-matchitem">' + (it.svg || '') + '<span>' + esc(String(it.key == null ? '' : it.key)) + '</span></div>';
          }).join('') + '</div></div>';
      }
    }
    h += '<p class="bk-ans"><b>答案：</b>' + ansTxt + '</p>';
    if (q.solutionHtml) h += '<details class="bk-sol"><summary>查看解析</summary><div class="bk-solbody">' + q.solutionHtml + '</div></details>';
    return '<section class="bk-v">' + h + '</section>';
  }

  /* 折叠区里的「模板信息 / 原题对照」 */
  function tplInfoHtml(t) {
    var h = '';
    if (t.source) h += '<p class="small muted">' + esc(t.source) + '</p>';
    if (t.originalFig) {
      h += '<div class="bk-origwrap"><a href="' + esc(t.originalFig) + '" target="_blank" rel="noopener" title="点击看大图">' +
        '<img src="' + esc(t.originalFig) + '" alt="原题配图" class="bk-origimg"></a>' +
        '<div class="small muted">原题配图（从原卷截图裁剪）</div></div>';
    }
    if (t.originalImage) {
      h += '<div class="bk-origwrap"><a href="' + esc(t.originalImage) + '" target="_blank" rel="noopener" title="点击看大图">' +
        '<img src="' + esc(t.originalImage) + '" alt="原题" class="bk-origimg"></a>' +
        '<div class="small muted">原卷截图（' + esc(t.originalImage.split('/').pop()) + '）</div></div>';
    } else if (!t.originalFig) {
      h += '<p class="small muted">（没有录入原卷截图）</p>';
    }
    h += '<div class="bk-sub">原始题干（含占位符）</div>' + stemLangHtml(t);
    var vs = t.vars || {}, vk = Object.keys(vs);
    if (vk.length) {
      h += '<div class="bk-sub">变量</div><ul class="bk-ul">' + vk.map(function (k) {
        var v = vs[k], d;
        if (v && typeof v === 'object') {
          if (v.from) d = 'pick：' + JSON.stringify(v.from);
          else d = (v.min != null ? v.min : '?') + ' ~ ' + (v.max != null ? v.max : '?') +
            (v.step != null ? '，步长 ' + v.step : '') + (v.digits != null ? '，' + v.digits + ' 位小数' : '');
        } else d = JSON.stringify(v);
        return '<li><code>' + esc(k) + '</code> ' + esc(d) + '</li>';
      }).join('') + '</ul>';
    }
    var dk = Object.keys(t.derived || {});
    if (dk.length) h += '<div class="bk-sub">导出量</div><p class="small"><code>' + esc(dk.join(', ')) + '</code></p>';
    if (t.constraints && t.constraints.length) {
      h += '<div class="bk-sub">约束</div><ul class="bk-ul">' + t.constraints.map(function (c) {
        return '<li><code>' + esc(c) + '</code></li>';
      }).join('') + '</ul>';
    }
    if (t.tags && t.tags.length) h += '<div class="bk-sub">标签</div><p class="small muted">' + esc(t.tags.join(' · ')) + '</p>';
    h += '<div class="bk-sub">模板 id</div><p class="small"><code>' + esc(t.id) + '</code>' +
      (t.original ? ' · <span class="pill ok">有原题模式</span>' : '') + '</p>';
    return h;
  }

  /* 顶部统计面板 */
  function renderBankStats() {
    var srcs = checkedSources('#bankSrcBox'), allBank = Bank.all();
    var list = allBank.filter(function (t) { return !srcs.length || srcs.indexOf(sourceSetOf(t)) >= 0; });
    var p = Store.progress(), mastered = 0, seen = 0, bySrc = {};
    list.forEach(function (t) {
      var st = p[t.id] || {};
      if (st.seen) seen++;
      if (st.mastered) mastered++;
      var s = sourceSetOf(t);
      bySrc[s] = (bySrc[s] || 0) + 1;
    });
    var ss = Object.keys(bySrc).sort();
    var rows = ss.map(function (s) {
      return '<tr><td>' + esc(s) + '</td><td>' + bySrc[s] + '</td></tr>';
    }).join('');
    $('#bankStats').innerHTML =
      '<div class="bk-statgrid">' +
      '<div class="bk-stat"><span>当前列表</span><b>' + list.length + '</b></div>' +
      '<div class="bk-stat"><span>题库总数</span><b>' + allBank.length + '</b></div>' +
      '<div class="bk-stat"><span>来源</span><b>' + ss.length + '</b></div>' +
      '<div class="bk-stat"><span>练过</span><b>' + seen + '</b></div>' +
      '<div class="bk-stat"><span>已掌握</span><b>' + mastered + '</b></div>' +
      '</div>' +
      '<details class="bk-tpl"><summary>按来源分布</summary><table class="tbl"><thead><tr><th>来源</th><th>题数</th></tr></thead><tbody>' +
      rows + '</tbody></table></details>';
  }

  /* 「再出 3 例」的可重复点状态：每次点都应避开已显示过的数值，别让学生连看三道一模一样的题。
     bankShown[id] = 已经显示过的变式 sig 集合（初始那 1 例也会记进去）。
     注意：按钮不再 disabled —— 变式是现抽的，理论上想看多少看多少；
     撞车说明这题真抽不出新东西了（固定题或 sel 表只有几行），此时如实说明而不是假装失败。 */
  var bankShown = {};

  function bankQuery() {
    var el = $('#bankSearch');
    return el ? String(el.value || '').trim().toLowerCase() : '';
  }
  function matchQuery(t, q) {
    if (!q) return true;
    var qno = tplQNo(t);
    var hay = [t.id, t.title, t.topic, t.subject, t.source, sourceSetOf(t), tplStemText(t),
      (t.tags || []).join(' '), qno != null ? ('q' + qno) : ''].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  }

  /* 题库管理：每道题单独记住用户切换过的显示语言（未切过时回退到原题语言） */
  var bankLang = {};
  function bankLangOf(t) { return bankLang[t.id] || origLangOf(t); }
  function isBilingual(t) {
    var s = t && t.stem;
    return !!(s && typeof s === 'object' && !Array.isArray(s) && typeof s.en !== 'undefined' && typeof s.zh !== 'undefined');
  }

  function renderBankList() {
    var srcs = checkedSources('#bankSrcBox');
    var q = bankQuery();
    var allBank = Bank.all();
    var all = allBank.filter(function (t) {
      return (!srcs.length || srcs.indexOf(sourceSetOf(t)) >= 0) && matchQuery(t, q);
    });
    var custom = Store.customBank().map(function (t) { return t.id; });
    $('#bankInfo').innerHTML = '共 ' + all.length + ' / ' + allBank.length + ' 个题型模板（内置 ' + Bank.base.length +
      '，本机导入 ' + custom.length + '）' + (srcs.length ? ' · 已按来源筛选' : '') + (q ? ' · 关键词「' + esc(q) + '」' : '');
    renderBankStats();
    if (!all.length) { $('#bankList').innerHTML = '<p class="muted">没有符合条件的题型。</p>'; return; }
    var p = Store.progress();
    bankShown = {};   // 重绘列表时清掉「已显示变式」记录，避免下次复用旧的
    $('#bankList').innerHTML = all.map(function (t) {
      var st = p[t.id] || {};
      var qno = tplQNo(t);
      var lang = bankLangOf(t);
      var badge = qno != null
        ? '<span class="bk-no" title="' + esc(sourceSetOf(t)) + ' · 第 ' + qno + ' 题">Q' + qno + '</span>'
        : '<span class="bk-no bk-nox" title="示例模板，不对应原卷题号">—</span>';
      var qq;
      try { qq = Generator.instantiate(t, null, { lang: lang }); } catch (e) { qq = null; }
      // 初始那 1 例也算「已显示」，否则第一次点「再出 3 例」会把它又抽一遍
      if (qq && qq.sig) {
        if (!bankShown[t.id]) bankShown[t.id] = {};
        bankShown[t.id][qq.sig] = 1;
      }
      var state = st.mastered ? '<span class="pill ok">已掌握</span>'
        : (st.seen ? '<span class="pill">练过 ' + st.seen + ' 次</span>' : '<span class="pill new">未练</span>');
      return '<article class="bk-card" id="bk-' + esc(t.id) + '">' +
        '<header class="bk-head">' + badge +
        '<span class="bk-topic">' + esc(t.topic || t.subject || '未分类') + '</span>' +
        (t.title ? '<span class="bk-title">' + esc(t.title) + '</span>' : '') +
        '<span class="bk-meta">' + esc(sourceSetOf(t)) + ' · 难度 ' + stars(t.difficulty || 2) + '</span>' +
        '<span class="bk-state">' + state +
        (custom.indexOf(t.id) >= 0 ? ' <span class="pill review">本机</span>' : '') + '</span>' +
        '</header>' +
        '<div class="bk-var" data-var="' + esc(t.id) + '">' + variantHtml(qq, '变式示例') + '</div>' +
        '<details class="bk-tpl"><summary>模板信息 · 原题对照</summary><div class="bk-tplbody">' + tplInfoHtml(t) + '</div></details>' +
        '<div class="row bk-actions">' +
        (isBilingual(t) ? '<button class="btn sm" data-langtoggle="' + esc(t.id) + '">🌐 ' + (lang === 'en' ? 'EN' : '中文') + '</button>' : '') +
        '<button class="btn sm" data-preview="' + esc(t.id) + '">再出 3 例</button>' +
        (t.original ? '<button class="btn sm" data-orig="' + esc(t.id) + '">看原题数值</button>' : '') +
        (custom.indexOf(t.id) >= 0 ? '<button class="btn sm" data-del="' + esc(t.id) + '">删除</button>' : '') +
        '<span class="spacer"></span><code class="small muted">' + esc(t.id) + '</code>' +
        '</div></article>';
    }).join('');
    $$('#bankList [data-preview]').forEach(function (b) {
      var id = b.dataset.preview;
      b.addEventListener('click', function () {
        var tpl = Bank.byId(id);
        var box = $('.bk-var[data-var="' + id + '"]');
        if (!tpl || !box) return;
        if (!bankShown[id]) bankShown[id] = {};
        var shown = bankShown[id];
        var before = Object.keys(shown).length;   // 本批之前已显示的题数（含初始那 1 例）
        var n = 0, out = '';
        for (var i = 0; i < 3; i++) {
          var qq;
          try {
            qq = Generator.instantiate(tpl, { count: shown }, { lang: bankLangOf(tpl) });
          } catch (e) { qq = null; }
          if (!qq || shown[qq.sig]) continue;     // 撞车（只有固定题会）或生成失败，跳过
          shown[qq.sig] = 1;
          out += variantHtml(qq, '变式 ' + (before + ++n));
        }
        if (out) {
          box.insertAdjacentHTML('beforeend', out);
        } else if (tpl.noVariantReason) {
          /* 明确标了 noVariantReason ⇒ 是 vars:{} 的固定题，如实说明 */
          box.insertAdjacentHTML('beforeend',
            '<section class="bk-v"><p class="bk-flag">这题是固定题，没有更多变式：'
            + esc(tpl.noVariantReason) + '</p></section>');
        } else {
          /* 没标 noVariantReason 却抽不出新的 ⇒ 变式空间太小（不是固定题），说清楚已全部列出 */
          box.insertAdjacentHTML('beforeend',
            '<section class="bk-v"><p class="bk-flag">变式已全部列出（共 '
            + Object.keys(shown).length + ' 例）。这题能变的数值就这些，'
            + '想练同类更多花样请换一个题型。</p></section>');
        }
        b.textContent = '再出 3 例 · 已显示 ' + Object.keys(shown).length + ' 例';
      });
    });
    $$('#bankList [data-langtoggle]').forEach(function (b) {
      b.addEventListener('click', function () {
        var id = b.dataset.langtoggle;
        var tpl = Bank.byId(id);
        if (!tpl) return;
        var cur = bankLang[id] || origLangOf(tpl);
        var next = (cur === 'en') ? 'zh' : 'en';
        bankLang[id] = next;
        var box = $('.bk-var[data-var="' + id + '"]');
        if (!box) return;
        var qq = null;
        try { qq = Generator.instantiate(tpl, null, { lang: next }); } catch (e) { qq = null; }
        box.innerHTML = variantHtml(qq, '变式示例');
        /* 切换语言后，重置「再出 3 例」按钮与已显示记录，让它按新语言重新来 */
        var card = box.closest('.bk-card');
        var prev = card && card.querySelector('[data-preview]');
        if (prev) {
          prev.textContent = '再出 3 例';
          if (bankShown[id]) bankShown[id] = {};
          if (qq && qq.sig) bankShown[id][qq.sig] = 1;   // 新语言下这 1 例算已显示
        }
        b.textContent = '🌐 ' + (next === 'en' ? 'EN' : '中文');
      });
    });
    $$('#bankList [data-orig]').forEach(function (b) {
      b.addEventListener('click', function () {
        var tpl = Bank.byId(b.dataset.orig);
        var box = $('.bk-var[data-var="' + b.dataset.orig + '"]');
        if (!tpl || !box) return;
        var qq = null;
        try { qq = Generator.instantiate(tpl, null, { original: true, lang: origLangOf(tpl) }); } catch (e) { qq = null; }
        box.insertAdjacentHTML('beforeend', variantHtml(qq, '原题数值（原卷那一题）'));
        b.disabled = true;
        b.textContent = '已插入原题';
      });
    });
    $$('#bankList [data-del]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (!confirm('删除这个本机导入的题型？')) return;
        Store.saveCustomBank(Store.customBank().filter(function (t) { return t.id !== b.dataset.del; }));
        renderBank();
      });
    });
  }
  function renderBank() {
    renderBankSources();
    renderBankList();
  }

  function doImport(text) {
    var data;
    try { data = JSON.parse(text); } catch (e) { $('#importMsg').innerHTML = '<span style="color:var(--bad)">JSON 解析失败：' + esc(e.message) + '</span>'; return; }
    var list = Array.isArray(data) ? data : (data.templates ? data.templates : [data]);
    var bad = list.filter(function (t) { return !t || !t.id || !t.stem || !t.answer; });
    if (bad.length) { $('#importMsg').innerHTML = '<span style="color:var(--bad)">有 ' + bad.length + ' 条模板缺少 id / stem / answer 字段</span>'; return; }
    var r = Store.mergeCustomBank(list);
    $('#importMsg').innerHTML = '<span style="color:var(--ok)">导入成功：新增 ' + r.added + ' 条，更新 ' + r.updated + ' 条，本机题库共 ' + r.total + ' 条</span>';
    toast('导入成功');
    renderStart(); fillPaperSelects();
  }

  /* ---------------- 多设备同步 ---------------- */
  function syncCode(full) {
    var c = Store.current();
    return Sync.makeCode({
      sid: c.sid, dev: c.devId, ts: Date.now(), full: !!full,
      from: Store.lastSync(),
      progress: Store.progress(), wrong: Store.wrongAll(),
      history: Store.history(),
      name: c.name || ''
    });
  }
  function importCode(text) {
    var d = Sync.parseCode(text);
    Store.ensureProfileBySid(d.sid, d.dev);   // 按码中编号归位/新建学生，再合并
    var prevWrong = Store.wrongAll();   // 合并前本机错题（含 instances 历史）
    var cur = Sync.normalize(Sync.packLocal(Store.progress(), prevWrong));
    var r = Sync.merge(cur, d);
    var out = Sync.toLocal(cur);
    out.wrong = Store.preserveWrongInstances(out.wrong, prevWrong);
    Store.saveProgress(out.progress);
    Store.saveWrong(out.wrong);
    Store.setLastSync(Date.now());
    if (d.name && !Store.isRealName(Store.current().name)) Store.renameProfile(Store.current().id, d.name);
    return r;
  }
  /* 按名字在云端索引里查找同名档案；命中则归位到其 sid（跨设备认人），否则新建 */
  var _idxCache = null;
  function fetchCloudIndex() {
    if (_idxCache) return Promise.resolve(_idxCache);
    return fetch('data/state/index.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (j) {
        var m = {};
        Object.keys(j || {}).forEach(function (k) { m[k.toLowerCase()] = { sid: j[k], name: k }; });
        _idxCache = m;
        return m;
      })
      .catch(function () { return {}; });
  }
  function joinOrCreate(name, done) {
    fetchCloudIndex().then(function (idx) {
      var key = (name || '').trim().toLowerCase();
      var hit = idx ? idx[key] : null;
      if (hit && hit.sid) {
        var p = Store.profileByName(name);                 // 本机同名档案（编号可能不同）
        if (!p) p = Store.ensureProfileBySid(hit.sid);    // 没有则按云端编号新建
        else if (p.sid !== hit.sid) Store.setProfileSid(p.id, hit.sid); // 编号不对 -> 归位到云端 sid
        if (name && !Store.isRealName(p.name)) Store.renameProfile(p.id, name);
        Store.setCurrent(p.id);
        toast('已关联到云端同名档案「' + name + '」');
      } else {
        Store.addProfile(name);
      }
      done();
    }).catch(function () {
      Store.addProfile(name);
      done();
    });
  }
  function pullCloud(quiet, replace) {
    var c = Store.current();
    return fetch('data/state/' + c.sid + '.json?t=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (!j) { if (!quiet) toast('云端还没有这个编号的进度'); return null; }
        // 防御异步切换串档：如果切换学生后当前 sid 已不是本次请求的目标，则丢弃
        if (Store.current().sid !== c.sid) { return null; }
        var nonEmpty = Object.keys(j.p || {}).length || (j.w || []).length;
        // 名字已在云端索引中的学生：云端为准整份覆盖（清掉本机孤立错题），但空云端不覆盖以免误删新学生
        if (replace && nonEmpty) {
          var r = Store.applyCloud(j, true);
          renderStart();
          if (!quiet) toast('已按云端记录同步（整份覆盖）');
          return r;
        }
        var r2 = Store.applyCloud(j, false);
        renderStart();
        if (!quiet) toast('已合并云端：新增 ' + r2.pNew + ' 题，更新 ' + r2.pUpd + ' 题');
        return r2;
      })
      .catch(function (e) { if (!quiet) toast('拉取失败：' + e.message); return null; });
  }
  /* 启动时把本机档案按云端姓名索引归位：同名但编号不同 -> 改到云端编号；并去除同名重复档案。
     这样各浏览器对同一名字都收敛到同一个云端 sid，不再出现 7/42/0 各显神通。 */
  function reconcileFromIndex() {
    if (!_idxCache) return;
    // 1) 同名且编号与索引不一致的，改到云端编号
    Store.profiles().forEach(function (p) {
      var key = (p.name || '').trim().toLowerCase();
      var hit = _idxCache[key];
      if (hit && hit.sid && p.sid !== hit.sid) Store.setProfileSid(p.id, hit.sid);
    });
    // 2) 去重：同一名字仍出现多个档案时，只保留编号与索引一致（或第一个），其余删除
    var list = Store.profiles(), keep = {}, removes = [];
    list.forEach(function (p) {
      var key = (p.name || '').trim().toLowerCase();
      var hit = _idxCache[key];
      var pref = hit && hit.sid ? hit.sid : null;
      if (keep[key] == null) { keep[key] = p.id; return; }
      var favored = (pref && p.sid === pref) ? p.id : keep[key];
      var drop = (favored === p.id) ? keep[key] : p.id;
      keep[key] = favored; removes.push(drop);
    });
    removes.forEach(function (id) { Store.removeProfile(id); });
  }

  /* 同步当前学生：若名字已在云端索引中，则云端为准整份覆盖（replace）；否则按 updatedAt 合并 */
  function syncCurrentProfile(quiet) {
    var c = Store.current();
    var replace = false;
    if (_idxCache) {
      var key = (c.name || '').trim().toLowerCase();
      var hit = _idxCache[key];
      if (hit && hit.sid) {
        if (c.sid !== hit.sid) { Store.setProfileSid(c.id, hit.sid); c = Store.current(); }
        replace = true;
      }
    }
    return pullCloud(quiet, replace);
  }
  function showCode(code) {
    var ta = $('#sendCode');
    ta.value = code;
    ta.classList.remove('hidden');
    $('#sendBox').classList.remove('hidden');
    $('#sendInfo').textContent = code.length + ' 字符';
    ta.select();
  }
  function copyText(el) {
    if (!el) return;
    el.select(); el.setSelectionRange(0, 999999);
    try {
      if (navigator.clipboard) { navigator.clipboard.writeText(el.value); toast('已复制'); return; }
    } catch (e) { }
    try { document.execCommand('copy'); toast('已复制'); } catch (e) { toast('请手动全选复制'); }
  }
  function mailCode(code) {
    var st = Store.settings();
    var c = Store.current();
    var to = (st.parentEmail || '').trim();
    if (!to) {
      to = prompt('家长邮箱（用于接收同步码）', '');
      if (!to) return;
      st.parentEmail = to.trim(); Store.saveSettings(st);
    }
    var subject = '一次一百分 同步码 ' + (c.sid || '');
    var body = code + '\n\n—— 把这串码交给 WorkBuddy 合并即可同步进度。';
    window.location.href = 'mailto:' + encodeURIComponent(to) +
      '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
  }

  /* 图选项题的 options 是空字符串（图在 optionsSvg 里），grader 会把「你写」写成（未作答）。
     有选项下标时改写成「选项 A（题图）」，免得判卷时误以为学生根本没答。 */
  function answerLabel(given, picked) {
    /* 选项本身有文字（如「23」）就显示文字；只有图选项（空字符串 →（未作答））才回退到选项字母 */
    if (given && given !== '（未作答）') return given;
    if (picked !== null && picked !== undefined && !(Array.isArray(picked) && !picked.length)) {
      var letters = Array.isArray(picked)
        ? picked.map(function (i) { return optLetter(i); }).join('+')
        : optLetter(picked);
      return '选项' + letters + '（题图）';
    }
    return given || '';
  }

  /* 把一轮作答整理成家长/老师能直接读的文字 */
  function roundSummaryText(results) {
    if (!results || !results.length) return '';
    var ok = results.filter(function (r) { return r.ok; }).length;
    var lines = ['本轮答卷汇总', '──────────────'];
    results.forEach(function (r, i) {
      var mark = r.ok ? '✓ 对' : '✗ 错';
      var line = (i + 1) + '. [' + mark + '] ' + (r.stemText || '').replace(/\s+/g, ' ').slice(0, 80);
      var written = answerLabel(r.given, r.pickedIndex);
      if (!r.ok) line += '　你写：' + written + '　正确答案：' + r.expected;
      else if (written) line += '　你写：' + written;
      lines.push(line);
    });
    lines.push('');
    lines.push('共 ' + results.length + ' 题，答对 ' + ok + ' 题（' + Math.round(ok / results.length * 100) + '%）');
    return lines.join('\n');
  }

  /* 把答卷 + 同步码发到用户邮箱（dbsquared1311@hotmail.com），用户再粘回 WorkBuddy 合并入库 */
  function mailWB(code) {
    var c = Store.current();
    var to = 'dbsquared1311@hotmail.com';
    var stats = SRS.stats();
    var head = '一次一百分 同步（学生 ' + (c.name || c.sid || '?') + '）\n' +
      '已掌握 ' + stats.mastered + ' / 待清错题 ' + stats.wrong + ' / 到期待检测 ' + stats.due + '\n';
    var summary = roundSummaryText(lastResults);
    var body = head + (summary ? (summary + '\n\n') : '') +
      '── 同步码（把下面这串粘回 WorkBuddy 即可合并入库）──\n' + code;
    var subject = '[1a1m-sync] ' + (c.sid || '');
    window.location.href = 'mailto:' + encodeURIComponent(to) +
      '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
  }

  /* ---------------- 自动发邮件（学生无需任何操作） ----------------
   * 纯静态站点本身不能发信，这里借第三方表单服务把内容转发到 Agent Mail。
   * 目标已激活（token 形式），邮件正文带 [1a1m-sync] 主题，后台定时任务自动收取、
   * 抠出同步码合并入库并推送，学生/家长无需再手动粘码。 */
  var AUTO_MAIL_ENDPOINT = 'https://formsubmit.co/4fd5f730f8f82d264ba0e95a64c20770';

  // 用隐藏 iframe + 表单 POST（官方推荐用法），跨域提交不依赖 CORS，比 fetch 稳
  function autoSendEmail(subject, body) {
    try {
      var ifr = document.createElement('iframe');
      ifr.name = 'a1m1mail' + Date.now();
      ifr.style.display = 'none';
      document.body.appendChild(ifr);

      var form = document.createElement('form');
      form.method = 'POST';
      form.action = AUTO_MAIL_ENDPOINT;
      form.target = ifr.name;
      form.style.display = 'none';

      var fields = { _subject: subject, message: body, _captcha: 'false', _template: 'table' };
      Object.keys(fields).forEach(function (k) {
        var i = document.createElement('input');
        i.type = 'hidden'; i.name = k; i.value = fields[k];
        form.appendChild(i);
      });
      document.body.appendChild(form);
      form.submit();

      setTimeout(function () {
        if (form.parentNode) form.parentNode.removeChild(form);
        if (ifr.parentNode) ifr.parentNode.removeChild(ifr);
      }, 8000);
    } catch (e) { /* 静默失败，不打扰学生 */ }
  }

  /* 试卷的答卷汇总 */
  function paperSummaryText(p) {
    if (!p || !p.questions.length) return '';
    var lines = ['试卷答卷汇总', '──────────────'];
    p.questions.forEach(function (q, i) {
      var a = p.answers[q.key] || {};
      var line = (i + 1) + '. [' + (a.ok ? '✓ 对' : '✗ 错') + '] ' +
        (q.stemText || '').replace(/\s+/g, ' ').slice(0, 80);
      if (!a.ok) line += '　你写：' + (answerLabel(a.given, q.type === 'choice' ? a.picked : null) || '(空)') +
        '　正确答案：' + (a.expected || '');
      lines.push(line);
    });
    var ok = p.questions.filter(function (q) { return p.answers[q.key] && p.answers[q.key].ok; }).length;
    lines.push('');
    lines.push('共 ' + p.questions.length + ' 题，答对 ' + ok + ' 题（' +
      Math.round(ok / p.questions.length * 100) + '%）');
    return lines.join('\n');
  }

  /* ---------- 自动汇报防重入 ----------
   * 一轮只有一个 runId；同一 runId 只自动发一次信。
   * 标记写在 localStorage（跨标签页共享），先落标记再发信 —— 宁可漏一封，也不要同一轮发两封。
   * 标记保留 7 天，过期自动失效，避免 localStorage 无限增长。 */
  var MAIL_DEDUPE_PREFIX = 'a1m1:mailed:';
  var MAIL_DEDUPE_TTL = 7 * 86400000;
  function mailDedupeKey(runId) { return MAIL_DEDUPE_PREFIX + String(runId); }
  function wasMailed(runId) {
    if (!runId) return false;
    try {
      var ts = +localStorage.getItem(mailDedupeKey(runId));
      return !!ts && (Date.now() - ts) < MAIL_DEDUPE_TTL;
    } catch (e) { return false; }
  }
  function markMailed(runId) {
    if (!runId) return;
    try { localStorage.setItem(mailDedupeKey(runId), String(Date.now())); } catch (e) {}
  }
  function newRunId(prefix) {
    return (prefix || 'R') + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }

  /* 交卷 / 练完一轮后自动把「答卷汇总 + 同步码」发到家长邮箱 */
  function autoMailReport(kind, reportText, runId) {
    if (!runId || wasMailed(runId)) return false;
    var c = Store.current();
    var stats = SRS.stats();
    var head = '一次一百分 自动汇报（学生 ' + (c.name || c.sid || '?') + '｜' + kind + '）\n' +
      '轮次ID：' + runId + '\n' +
      '已掌握 ' + stats.mastered + ' / 待清错题 ' + stats.wrong + ' / 到期待检测 ' + stats.due + '\n';
    var body = head + (reportText ? ('\n' + reportText + '\n\n') : '\n') +
      '── 同步码（后台自动收取合并，无需手动操作）──\n' + syncCode(true);
    markMailed(runId);                         // 先落标记，跨标签页/连点都不会发第二封
    autoSendEmail('[1a1m-sync] ' + (c.sid || '') + ' ' + kind, body);
    return true;
  }

  /* ---------------- 题目反馈（bug 上报，同样走 FormSubmit 到家长邮箱） ---------------- */
  function bugReportBody(tplId, q, desc) {
    var c = Store.current();
    var lines = ['一次一百分 · 题目反馈', '────────────────────',
      '学生：' + (c.name || c.sid || '?'),
      '题目ID：' + (tplId || '?'),
      '类型：' + (q.type || '?'),
      '题干：' + (q.stemText || '')];
    if (q.type === 'match') {
      lines.push('配对（左→右）：' + computeCorrectLinks(q).map(function (lk) { return '左' + (lk[0] + 1) + '→右' + (lk[1] + 1); }).join('  '));
    } else if (q.type === 'choice') {
      lines.push('选项：' + (q.options || []).map(function (o, k) { return optLetter(k) + '. ' + o; }).join('  '));
      var ci = q.correctIndex;
      lines.push('正确答案：' + (Array.isArray(ci) ? ci.map(function (i) { return optLetter(i); }).join('+') : optLetter(ci)));
    } else {
      lines.push('正确答案：' + (q.display != null ? q.display : ''));
    }
    if (q.vars) lines.push('变量：' + JSON.stringify(q.vars));
    lines.push('用户描述：' + (desc || '(未填写)'));
    lines.push('');
    lines.push('（把本邮件转发给 WorkBuddy 即可定位并修复该题）');
    return lines.join('\n');
  }
  function sendBugReport(tplId, q, desc) {
    autoSendEmail('[1a1m-bug] ' + (tplId || ''), bugReportBody(tplId, q, desc));
    toast('已发送反馈，谢谢！');
  }
  /* 练习模式：在 #qfb 渲染反馈按钮 + 内联输入框 */
  function renderBugFeedback(boxId, tplId, q) {
    var box = $(boxId);
    box.innerHTML = '<button type="button" class="bugbtn" id="btnBug">⚠ 反馈题目</button>' +
      '<div class="bugbox hidden" id="bugBox"><textarea class="bugta" id="bugTa" placeholder="请描述这道题的问题（可选）："></textarea>' +
      '<div class="row"><button type="button" class="btn sm" id="bugSend">发送反馈</button><button type="button" class="btn sm" id="bugCancel">取消</button></div></div>';
    $('#btnBug').addEventListener('click', function () {
      $('#bugBox').classList.toggle('hidden');
      if (!$('#bugBox').classList.contains('hidden')) $('#bugTa').focus();
    });
    $('#bugCancel').addEventListener('click', function () { $('#bugBox').classList.add('hidden'); });
    $('#bugSend').addEventListener('click', function () {
      sendBugReport(tplId, q, $('#bugTa').value.trim());
      $('#bugBox').classList.add('hidden');
    });
  }
  /* 试卷模式：#paperArea 内每题一个反馈块，用事件委托（只挂一次） */
  function wirePaperBugFeedback() {
    $('#paperArea').addEventListener('click', function (e) {
      var t = e.target;
      var b = t.closest ? t.closest('.bugbtn') : null;
      if (b) {
        var box = b.parentElement.querySelector('.bugbox');
        box.classList.toggle('hidden');
        if (!box.classList.contains('hidden')) { var ta = box.querySelector('.bugta'); if (ta) ta.focus(); }
        return;
      }
      var c = t.closest ? t.closest('.bugcancel') : null;
      if (c) { c.closest('.bugbox').classList.add('hidden'); return; }
      var sd = t.closest ? t.closest('.bugsend') : null;
      if (sd) {
        var pw = sd.closest('.paper-q');
        var qk = pw.dataset.key;
        var q = paper.questions.filter(function (x) { return x.key === qk; })[0];
        var ta = pw.querySelector('.bugta');
        sendBugReport(q.tplId, q, ta ? ta.value.trim() : '');
        pw.querySelector('.bugbox').classList.add('hidden');
      }
    });
  }

  /* ---------------- 设置 ---------------- */
  function fillSettings() {
    var s = Store.settings();
    $('#setSize').value = s.sessionSize;
    $('#setNew').value = s.newPerSession;
    $('#setStreak').value = s.masterStreak;
    $('#setNeed').value = s.wrongNeed;
    $('#setRetry').checked = !!s.retryInSession;
  }

  /* ---------------- 启动 ---------------- */
  function boot() {
    // 主题
    var theme = localStorage.getItem('a1p100:theme');
    if (theme) document.documentElement.dataset.theme = theme;

    Bank.load().then(function () {
      renderStart(); fillPaperSelects(); fillSettings(); updateWho();
      /* 先把试卷限时数据读进来，再尝试接回上次没交卷的限时卷（倒计时按原截止时刻继续） */
      Papers.load().then(function () {
        refreshPaperTimerUI(true);
        try { restorePaperRun(); } catch (e) { console.warn('恢复限时卷失败', e); }
      });
      if (Store.settings().autoSync !== false) {
        // 先拉云端姓名索引，把本机档案归位到权威 sid，再按云端记录同步（同名即覆盖）
        fetchCloudIndex().then(function () {
          reconcileFromIndex();
          syncCurrentProfile(true);
        });
      }
    }).catch(function (e) {
      console.error(e);
      renderStart();
      toast('题库加载失败：' + e.message);
    });

    $$('#tabs button').forEach(function (b) { b.addEventListener('click', function () { switchView(b.dataset.view); }); });

    $$('[data-mode]').forEach(function (b) {
      b.addEventListener('click', function () { startSession(b.dataset.mode); });
    });
    $('#topicBtns').addEventListener('click', function (e) {
      var t = e.target.closest('[data-topic]'); if (t) startSession('topic', t.dataset.topic);
    });
    $('#btnQuit').addEventListener('click', function () {
      if (confirm('结束本轮并查看成绩？')) finishSession();
    });
    $('#btnWrongPaper').addEventListener('click', genWrongPaper);
    $('#btnAgain').addEventListener('click', function () { $('#pResult').classList.add('hidden'); $('#pStart').classList.remove('hidden'); renderStart(); });
    $('#btnBackHome').addEventListener('click', function () { $('#pResult').classList.add('hidden'); $('#pStart').classList.remove('hidden'); renderStart(); });

    $('#ppSubject').addEventListener('change', function () { refreshTopics(); refreshPaperTimerUI(true); });
    $('#ppTopic').addEventListener('change', function () { refreshPaperTimerUI(true); });
    $('#ppSize').addEventListener('input', function () { ppSizeTouched = true; refreshPaperTimerUI(); });
    $('#ppTimerMin').addEventListener('input', function () { ppTimerTouched = true; refreshPaperTimerUI(); });
    $('#ppTimerOn').addEventListener('change', function () { refreshPaperTimerUI(true); });
    $('#ppTimerReset').addEventListener('click', function () { ppTimerTouched = false; refreshPaperTimerUI(true); toast('已按官方限时与本次题量重新折算'); });
    $('#btnTimerSubmit').addEventListener('click', function () { switchView('paper'); submitPaper(); });
    $('#btnTimeUpSubmit').addEventListener('click', function () { hideTimeUpDialog(); submitPaper({ fromTimeout: true }); });
    $('#btnTimeUpLater').addEventListener('click', hideTimeUpDialog);
    $('#btnGenPaper').addEventListener('click', genPaper);
    $('#btnPrintPaper').addEventListener('click', function () { window.print(); });
    $('#btnSubmitPaper').addEventListener('click', submitPaper);
    wirePaperBugFeedback();   // 试卷每题的反馈按钮（事件委托，只挂一次）

    $('#btnImport').addEventListener('click', function () { doImport($('#bankInput').value); $('#bankInput').value = ''; renderBank(); });
    $('#btnImportFile').addEventListener('click', function () { $('#fileInput').click(); });
    $('#fileInput').addEventListener('change', function (e) {
      var f = e.target.files[0]; if (!f) return;
      var fr = new FileReader();
      fr.onload = function () { $('#bankInput').value = fr.result; doImport(fr.result); renderBank(); };
      fr.readAsText(f, 'utf-8');
      e.target.value = '';
    });
    $('#btnBankReload').addEventListener('click', function () { Bank.load().then(function () { renderBank(); toast('已重新加载'); }); });
    $('#bankSrcBox').addEventListener('change', renderBankList);
    $('#bankSrcAll').addEventListener('click', function () {
      Array.prototype.forEach.call($('#bankSrcBox').querySelectorAll('input'), function (c) { c.checked = true; });
      renderBankList();
    });
    $('#bankSrcNone').addEventListener('click', function () {
      Array.prototype.forEach.call($('#bankSrcBox').querySelectorAll('input'), function (c) { c.checked = false; });
      renderBankList();
    });
    $('#bankSearch').addEventListener('input', renderBankList);
    $('#bankSearchClear').addEventListener('click', function () { $('#bankSearch').value = ''; renderBankList(); });

    /* ---- 发邮件（结果页，手动兜底） ---- */
    $('#btnSendResult').addEventListener('click', function () {
      if ($('#sendBox').classList.contains('hidden')) showCode(syncCode(false));
      else { $('#sendBox').classList.add('hidden'); $('#sendCode').classList.add('hidden'); }
    });
    $('#btnCopyCode').addEventListener('click', function () { copyText($('#sendCode')); });
    $('#btnMailCode').addEventListener('click', function () { mailCode($('#sendCode').value); });
    $('#btnMailWB').addEventListener('click', function () { mailWB(syncCode(true)); });

    $('#btnExport').addEventListener('click', function () {
      var box = $('#ioBox'); box.classList.remove('hidden');
      box.value = JSON.stringify(Store.exportAll(), null, 2);
      box.select();
    });
    $('#btnExportFile').addEventListener('click', function () { download('一次一百分-备份-' + Date.now() + '.json', JSON.stringify(Store.exportAll(), null, 2)); });
    $('#btnExportBank').addEventListener('click', function () {
      download('question-bank-' + Date.now() + '.json', JSON.stringify({ v: 1, templates: Bank.all() }, null, 2));
    });
    $('#btnImportAll').addEventListener('click', function () { $('#ioBox').classList.remove('hidden'); $('#ioRow').classList.remove('hidden'); $('#ioBox').value = ''; });
    $('#btnCancelImport').addEventListener('click', function () { $('#ioBox').classList.add('hidden'); $('#ioRow').classList.add('hidden'); });
    $('#btnDoImportAll').addEventListener('click', function () {
      try { Store.importAll(JSON.parse($('#ioBox').value)); toast('导入完成'); location.reload(); }
      catch (e) { toast('导入失败：' + e.message); }
    });

    $('#btnSaveSet').addEventListener('click', function () {
      var s = Store.settings();
      s.sessionSize = Math.max(3, Math.min(50, +$('#setSize').value || 10));
      s.newPerSession = Math.max(0, Math.min(20, +$('#setNew').value || 4));
      s.masterStreak = Math.max(2, Math.min(6, +$('#setStreak').value || 3));
      s.wrongNeed = Math.max(1, Math.min(5, +$('#setNeed').value || 2));
      s.retryInSession = $('#setRetry').checked;
      Store.saveSettings(s); toast('设置已保存'); renderStart();
    });
    $('#btnResetProg').addEventListener('click', function () {
      var nm = Store.current().name || '当前学生';
      if (confirm('清空【' + nm + '】的学习进度（错题本、掌握度、历史）？题库保留，其他学生不受影响。')) { Store.resetProgress(); location.reload(); }
    });
    $('#btnWipe').addEventListener('click', function () { if (confirm('清空全部数据，包括本机导入的题库？')) { Store.wipe(); location.reload(); } });

    $('#btnTheme').addEventListener('click', function () {
      var t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = t;
      localStorage.setItem('a1p100:theme', t);
    });
    $('#btnWho').addEventListener('click', function () {
      renderStudentList();
      $('#studentMask').classList.remove('hidden');
    });
    $('#btnStudentClose').addEventListener('click', function () { $('#studentMask').classList.add('hidden'); });
    $('#studentMask').addEventListener('click', function (e) { if (e.target === this) this.classList.add('hidden'); });
    $('#btnAddStudent').addEventListener('click', function () {
      var btn = this, inp = $('#newStudentName'), n = (inp.value || '').trim();
      if (!n) { toast('请输入姓名'); return; }
      var dup = Store.profileByName(n);
      if (dup) {
        toast('「' + dup.name + '」已存在，换一个名字再添加（如英文名/小名/网名）');
        inp.focus();
        return;
      }
      btn.disabled = true;
      joinOrCreate(n, function () {
        btn.disabled = false;
        inp.value = '';
        renderStudentList();
        afterStudentChange();
      });
    });

    document.addEventListener('keydown', function (e) {
      if (e.ctrlKey && e.key === 'Enter') { var b = $('#btnNext'); if (b) b.click(); }
    });
  }

  function updateWho() {
    var c = Store.current();
    $('#btnWho').textContent = c.name ? ('👤 ' + c.name) : '👤';
  }

  /* 学生管理弹层里的列表：切换 / 改名 / 删除 */
  function renderStudentList() {
    var list = Store.profiles(), cur = Store.currentId(), box = $('#studentList');
    box.innerHTML = '';
    list.forEach(function (p) {
      var item = document.createElement('div');
      item.className = 'list-item';
      var isCur = p.id === cur;
      var html = '<div class="row"><div class="t" style="flex:1">' + esc(p.name) +
        (isCur ? ' <span class="pill new">当前</span>' : '') + '</div>';
      if (!isCur) html += '<button class="btn sm" data-act="switch" data-id="' + p.id + '">切换</button>';
      html += ' <button class="btn sm" data-act="rename" data-id="' + p.id + '">改名</button>';
      if (list.length > 1) html += ' <button class="btn sm" data-act="del" data-id="' + p.id + '">删除</button>';
      html += '</div>';
      item.innerHTML = html;
      box.appendChild(item);
    });
    Array.prototype.forEach.call(box.querySelectorAll('button[data-act]'), function (b) {
      b.addEventListener('click', function () {
        var id = b.dataset.id, act = b.dataset.act;
        if (act === 'switch') { Store.setCurrent(id); closeStudentModal(); afterStudentChange(); }
        else if (act === 'rename') {
          var p = Store.profiles().filter(function (x) { return x.id === id; })[0];
          var n = prompt('修改学生姓名', p ? p.name : '');
          if (n !== null) {
            n = n.trim();
            if (!n) { toast('姓名不能为空'); return; }
            var dup = Store.profileByName(n);
            if (dup && dup.id !== id) { toast('「' + dup.name + '」已存在，换一个名字'); return; }
            Store.renameProfile(id, n); renderStudentList(); updateWho();
          }
        } else if (act === 'del') {
          var pp = Store.profiles().filter(function (x) { return x.id === id; })[0];
          if (confirm('删除学生「' + (pp ? pp.name : '') + '」及其全部进度？此操作不可恢复。')) {
            if (Store.removeProfile(id)) { renderStudentList(); afterStudentChange(); }
            else toast('至少保留一个学生');
          }
        }
      });
    });
  }
  function closeStudentModal() { $('#studentMask').classList.add('hidden'); }

  /* 切换学生后：刷新界面与当前视图，并拉取该学生的云端进度 */
  function afterStudentChange() {
    updateWho();
    /* 卷子是「某个学生」的：换人时先收起内存里的这份（限时卷的答案早已按原学生编号落盘），
       再尝试接回新学生自己没交的限时卷 —— 不然接着作答会把答案写进另一个学生的存档。 */
    if (paper && !paper.graded) {
      abandonPaperRun();
      restorePaperRun();
    }
    if (typeof renderStart === 'function') renderStart();
    var active = document.querySelector('#tabs button.active');
    var v = active ? active.dataset.view : 'practice';
    if (v === 'stats' && typeof renderStats === 'function') renderStats();
    else if (v === 'wrong' && typeof renderWrong === 'function') renderWrong();
    if (Store.settings().autoSync !== false) syncCurrentProfile(true);
  }
  function download(name, text) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = name; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  document.addEventListener('DOMContentLoaded', boot);
})(window);
