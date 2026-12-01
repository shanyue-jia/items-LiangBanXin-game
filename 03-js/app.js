/*!
 * 《两般心 · 地脉篇》核心引擎 · 第一步（可玩骨架）
 * -------------------------------------------------------------
 * 模块划分：
 *   Utils          纯函数：转义、富文本白名单、按钮构造、进度格
 *   DataLoader     读取 01-data 下三个 JSON 并建立 id 索引
 *   DSL            条件解析（testCondition / testConditions）
 *   Session        当前局状态：数值、昵称、已选文本、存档
 *   Renderer       节点 / 选项 / 结局四块渲染
 *   EffectManager  白名单特效：glitch / jumpscare / flood
 *   App            启动、昵称、事件绑定、节点跳转
 *
 * 约定：
 *   - 剧情与数值全部来自 01-data，本文件不硬编码任何剧情；
 *   - 昵称、剧情文本先转义，再按白名单还原 <em style="color:#B22222">；
 *   - effect 字段为白名单：没配的节点 / 选项一律无特效。
 * -------------------------------------------------------------
 */
(function () {
  'use strict';

  /* ───────────────────────── 常量 ───────────────────────── */

  var DATA_URLS = {
    story: '01-data/story.json',
    initialState: '01-data/initialState.json',
    balance: '01-data/balance.json'
  };
  var SAVE_KEY = 'liangbanxin.save.v1';
  var EM_OPEN = '<em style="color:#B22222">';
  var EM_CLOSE = '</em>';
  var PLACEHOLDER = '#玩家#';
  var DEFAULT_NAME = '无名客';
  var MAX_AUTO_HOPS = 200;
  var MAX_NAME_LENGTH = 12;

  /* 比较运算符表：仅支持这六种 */
  var CMP = {
    '>': function (a, b) { return a > b; },
    '>=': function (a, b) { return a >= b; },
    '<': function (a, b) { return a < b; },
    '<=': function (a, b) { return a <= b; },
    '==': function (a, b) { return a === b; },
    '!=': function (a, b) { return a !== b; }
  };
  /* 差值运算符表：|a - b| 与给定数字比较 */
  var ABS = {
    lt: function (d, n) { return d < n; },
    lte: function (d, n) { return d <= n; },
    gt: function (d, n) { return d > n; },
    gte: function (d, n) { return d >= n; },
    eq: function (d, n) { return d === n; }
  };

  /* ───────────────────────── 全局状态 ───────────────────────── */

  var Data = {
    story: null,
    balance: null,
    initial: null,
    byId: Object.create(null)
  };

  var Session = {
    state: {},
    nickname: '',
    nodeId: '',
    history: [],
    locked: false
  };

  var dom = {};

  /* ───────────────────────── Utils ───────────────────────── */

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  /** HTML 转义：& < > " ' 五个字符，昵称与剧情文本共用 */
  function escapeHTML(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text !== undefined && text !== null) { node.textContent = String(text); }
    return node;
  }

  /** 已转义文本按换行拆成文本节点 + <br>，绝不使用 innerHTML */
  function appendPlainText(parent, escapedText) {
    var parts = String(escapedText).split('\n');
    parts.forEach(function (line, index) {
      if (index > 0) { parent.appendChild(document.createElement('br')); }
      if (line) { parent.appendChild(document.createTextNode(line)); }
    });
  }

  /**
   * 富文本白名单渲染：
   *   1. 先按原始字符串切分 <em style="color:#B22222"> / </em> 标记；
   *   2. 每个文本片段先 escapeHTML，再替换 #玩家# 占位符（昵称同样已转义）；
   *   3. 命中 em 标记的片段放进 <em class="dark-line">。
   * 这样不做整段 innerHTML，也不会把昵称里的尖括号解释成标签。
   */
  function appendRichText(parent, raw, nickname) {
    var rest = String(raw == null ? '' : raw);
    var safeName = escapeHTML(nickname || '');
    var inEm = false;

    while (rest.length > 0) {
      var token = inEm ? EM_CLOSE : EM_OPEN;
      var at = rest.indexOf(token);
      var chunk = at === -1 ? rest : rest.slice(0, at);
      rest = at === -1 ? '' : rest.slice(at + token.length);

      var safe = escapeHTML(chunk).split(PLACEHOLDER).join(safeName);

      if (inEm) {
        var em = el('em', 'dark-line');
        appendPlainText(em, safe);
        parent.appendChild(em);
      } else {
        appendPlainText(parent, safe);
      }

      if (at === -1) { break; }
      inEm = !inEm;
    }
  }

  /** 按空行拆段，每段一个 <p> */
  function renderParagraphs(parent, raw, nickname) {
    String(raw == null ? '' : raw).split(/\n{2,}/).forEach(function (block) {
      if (!block.trim()) { return; }
      var p = el('p');
      appendRichText(p, block.trim(), nickname);
      parent.appendChild(p);
    });
  }

  function resolvePlaceholder(text) {
    return String(text == null ? '' : text).split(PLACEHOLDER).join(Session.nickname || '');
  }

  /** 进度格：clamp(round(值 / 上限 × 10), 0, 10) */
  function progressCells(value, cap) {
    if (!cap || cap <= 0) { return 0; }
    return Math.min(10, Math.max(0, Math.round(value / cap * 10)));
  }

  /* ───────────────────── 条件 DSL 解析 ───────────────────── */

  function operandValue(value, state) {
    if (typeof value === 'number') { return value; }
    if (typeof value === 'string' && has(state, value)) { return state[value]; }
    throw new Error('未声明的变量：' + value);
  }

  /**
   * 解析单条条件，支持两种形态：
   *
   * ① 比较式：{ "寒": { ">": "悯" } }
   *    - 外层键是左操作数，必须是已声明变量（如 寒）；
   *    - 内层只有一个键，即运算符（> >= < <= == !=）；
   *    - 内层值是右操作数，可以是数字，也可以是另一个变量名（字符串）。
   *    - 例：{ "察": { ">=": 8 } } 表示 察 >= 8。
   *
   * ② 差值式：{ "absDiff": { "寒": "悯", "lte": 1 } }
   *    - 先取两个变量的绝对差 |寒 - 悯|；
   *    - 再用 lte / lt / gt / gte / eq 与给定数字比较。
   *    - 注意：这里的「悯」是配对变量的值，不是键，所以两个变量要
   *      同时从「键」和「字符串值」两边收集，再校验恰好两个。
   *
   * 若结构非法或变量未声明，返回 false 并给出警告，避免整页崩溃。
   */
  function testCondition(condition, state) {
    try {
      return evaluateCondition(condition, state);
    } catch (error) {
      console.warn('[DSL] 条件求值失败：' + error.message, condition);
      return false;
    }
  }

  function evaluateCondition(condition, state) {
    if (!condition || typeof condition !== 'object' || Array.isArray(condition)) { return false; }
    var keys = Object.keys(condition);
    if (keys.length !== 1) { return false; }

    var key = keys[0];
    var spec = condition[key];

    if (key === 'absDiff') {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { return false; }
      var opKey = Object.keys(spec).filter(function (k) { return has(ABS, k); })[0];
      if (!opKey) { return false; }

      var vars = [];
      Object.keys(spec).forEach(function (k) {
        if (has(ABS, k)) { return; }
        if (vars.indexOf(k) < 0) { vars.push(k); }
        if (typeof spec[k] === 'string' && vars.indexOf(spec[k]) < 0) { vars.push(spec[k]); }
      });
      if (vars.length !== 2) { return false; }

      var diff = Math.abs(operandValue(vars[0], state) - operandValue(vars[1], state));
      return ABS[opKey](diff, spec[opKey]);
    }

    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) { return false; }
    var operators = Object.keys(spec);
    if (operators.length !== 1 || !has(CMP, operators[0])) { return false; }

    var left = operandValue(key, state);
    var right = operandValue(spec[operators[0]], state);
    return CMP[operators[0]](left, right);
  }

  /** conditions 为数组，全部成立才算成立；空数组 / 缺失视为无条件通过 */
  function testConditions(conditions, state) {
    if (!Array.isArray(conditions) || conditions.length === 0) { return true; }
    return conditions.every(function (condition) { return testCondition(condition, state); });
  }

  /* ───────────────────────── 数值结算 ───────────────────────── */

  function freshState() {
    var out = {};
    Object.keys(Data.initial || {}).forEach(function (key) { out[key] = Data.initial[key]; });
    return out;
  }

  function applyEffects(effects) {
    if (!effects || typeof effects !== 'object') { return; }
    Object.keys(effects).forEach(function (key) {
      var base = typeof Session.state[key] === 'number' ? Session.state[key] : 0;
      Session.state[key] = base + effects[key];
    });
  }

  /* ───────────────────────── 存档 ───────────────────────── */

  function saveGame() {
    if (!Session.nodeId) { return; }
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify({
        nodeId: Session.nodeId,
        state: Session.state,
        nickname: Session.nickname,
        history: Session.history
      }));
    } catch (error) {
      console.warn('[Save] 存档写入失败：' + error.message);
    }
  }

  function loadSave() {
    try {
      var raw = localStorage.getItem(SAVE_KEY);
      if (!raw) { return null; }
      var data = JSON.parse(raw);
      if (!data || !data.nodeId) { return null; }
      return data;
    } catch (error) {
      console.warn('[Save] 存档读取失败：' + error.message);
      return null;
    }
  }

  function clearSave() {
    try { localStorage.removeItem(SAVE_KEY); } catch (error) { /* 忽略 */ }
  }

  /* ─────────────────── EffectManager（白名单） ─────────────────── */

  /**
   * 触觉反馈：安卓支持 navigator.vibrate，iOS 不支持时静默跳过。
   */
  function vibrate(ms) {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try { navigator.vibrate(ms); } catch (error) { /* 静默 */ }
    }
  }

  /**
   * 音效接口预留：
   * 目前只打印日志，后续接音频文件时，把这里换成播放逻辑即可，
   * 所有已配置 effect 的节点 / 选项都会自动走这个入口。
   */
  function playSound(name) {
    console.log('[音效触发] ' + name);
  }

  var EffectManager = {
    layer: null,
    timers: [],

    init: function () {
      this.layer = document.getElementById('effects-layer');
    },

    /** 清理上一节点遗留的特效，避免叠加 */
    reset: function () {
      this.timers.forEach(function (id) { clearTimeout(id); });
      this.timers = [];
      if (this.layer) { this.layer.textContent = ''; }
      var scene = document.getElementById('scene');
      if (scene) { scene.classList.remove('fx-glitch', 'fx-jumpscare'); }
      unwrapJumpscare();
    },

    /**
     * 统一入口：effect 不存在直接返回（白名单，默认无特效）。
     * 支持两种写法：
     *   "effect": "glitch"
     *   "effect": { "type": "flood", "text": "断脉", "count": 40 }
     */
    apply: function (effect, context) {
      if (!effect) { return; }
      var config = typeof effect === 'string' ? { type: effect } : effect;
      if (!config || !config.type) { return; }

      if (['glitch', 'jumpscare', 'flood'].indexOf(config.type) < 0) {
        console.warn('[Effect] 未知特效类型：' + config.type);
        return;
      }

      // 只有白名单内、真正要触发的特效才走音效入口
      playSound(config.type);

      // 惊悚类特效给安卓机一次短震；iOS 不支持则静默跳过
      if (config.type === 'jumpscare' || config.type === 'glitch') {
        vibrate(30);
      }

      if (config.type === 'glitch') {
        this.glitch(config, context);
      } else if (config.type === 'jumpscare') {
        this.jumpscare(config, context);
      } else {
        this.flood(config);
      }
    },

    /** 选项特效专用：返回特效大致时长（毫秒），用于“先演再跳” */
    durationOf: function (effect) {
      if (!effect) { return 0; }
      var config = typeof effect === 'string' ? { type: effect } : effect;
      if (config.type === 'jumpscare') { return 700; }
      if (config.type === 'glitch') { return 420; }
      if (config.type === 'flood') { return 600; }
      return 0;
    },

    glitch: function (config, context) {
      var target = (context && context.scene) || document.getElementById('scene');
      if (!target) { return; }
      var duration = Number(config.duration) > 0 ? Number(config.duration) : 1200;
      target.classList.add('fx-glitch');
      this.timers.push(setTimeout(function () { target.classList.remove('fx-glitch'); }, duration));
    },

    jumpscare: function (config, context) {
      var target = (context && context.scene) || document.getElementById('scene');
      if (!target) { return; }
      var duration = Number(config.duration) > 0 ? Number(config.duration) : 900;

      if (config.text) {
        // 指定字：把文本节点中命中的字包成放大的暗红 span
        wrapTextOccurrences(target, String(config.text));
        this.timers.push(setTimeout(unwrapJumpscare, duration));
      } else {
        // 默认：整句放大变暗红
        target.classList.add('fx-jumpscare');
        this.timers.push(setTimeout(function () { target.classList.remove('fx-jumpscare'); }, duration));
      }
    },

    /** 满屏刷字：在固定层内批量生成绝对定位字块，动画结束后自动移除 */
    flood: function (config) {
      var layer = this.layer;
      if (!layer) { return; }

      var words = config.text
        ? (Array.isArray(config.text) ? config.text : [config.text])
        : ['死', '命', '断', '脉', '烬'];
      var count = Math.min(200, Math.max(8, Number(config.count) || 40));
      var viewport = window.innerWidth || 375;

      for (var i = 0; i < count; i++) {
        var span = document.createElement('span');
        span.className = 'flood-word';
        span.textContent = words[Math.floor(Math.random() * words.length)];
        span.style.top = (Math.random() * 100).toFixed(2) + '%';
        span.style.left = (100 + Math.random() * 30).toFixed(2) + '%';
        span.style.fontSize = (13 + Math.random() * Math.min(34, viewport / 12)).toFixed(0) + 'px';
        span.style.animationDuration = (0.55 + Math.random() * 0.8).toFixed(2) + 's';
        span.style.animationDelay = (Math.random() * 0.7).toFixed(2) + 's';
        span.style.opacity = (0.35 + Math.random() * 0.5).toFixed(2);
        span.addEventListener('animationend', function () { this.remove(); });
        layer.appendChild(span);
      }

      this.timers.push(setTimeout(function () {
        if (layer) { layer.textContent = ''; }
      }, 3600));
    }
  };

  /** 把 root 内所有命中的文本片段包成 <span class="fx-jumpscare-char"> */
  function wrapTextOccurrences(root, needle) {
    if (!needle) { return; }
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var targets = [];
    var node;
    while ((node = walker.nextNode())) {
      if (node.nodeValue && node.nodeValue.indexOf(needle) >= 0) { targets.push(node); }
    }
    targets.forEach(function (textNode) {
      var value = textNode.nodeValue;
      var fragment = document.createDocumentFragment();
      var from = 0;
      while (true) {
        var at = value.indexOf(needle, from);
        if (at < 0) {
          if (from < value.length) { fragment.appendChild(document.createTextNode(value.slice(from))); }
          break;
        }
        if (at > from) { fragment.appendChild(document.createTextNode(value.slice(from, at))); }
        var span = el('span', 'fx-jumpscare-char', needle);
        fragment.appendChild(span);
        from = at + needle.length;
      }
      if (textNode.parentNode) { textNode.parentNode.replaceChild(fragment, textNode); }
    });
  }

  function unwrapJumpscare() {
    Array.prototype.forEach.call(document.querySelectorAll('.fx-jumpscare-char'), function (span) {
      if (!span.parentNode) { return; }
      span.parentNode.replaceChild(document.createTextNode(span.textContent), span);
    });
  }

  /* ───────────────────────── 渲染 ───────────────────────── */

  function renderNode(node) {
    EffectManager.reset();
    Session.nodeId = node.id;
    Session.locked = false;
    dom.hudChapter.textContent = node.chapter || '';

    if (node.type === 'ending') {
      clearSave();               // 已到结局，不再提供“续上一局”
      showEnding(node);
    } else {
      dom.ending.hidden = true;
      dom.scene.hidden = false;
      dom.choices.hidden = false;
      dom.scene.textContent = '';
      renderParagraphs(dom.scene, node.text, Session.nickname);

      if (node.type === 'choice') {
        renderChoices(node);
      } else {
        renderContinue(node);
      }
      saveGame();
    }

    EffectManager.apply(node.effect, { scene: node.type === 'ending' ? dom.ending : dom.scene });
  }

  function renderChoices(node) {
    dom.choices.textContent = '';
    var visible = (node.choices || []).filter(function (choice) {
      return testConditions(choice.conditions, Session.state);
    });

    if (!visible.length) {
      dom.choices.appendChild(el('p', 'hint', '眼前没有可走的路。'));
      console.warn('[Engine] 节点 ' + node.id + ' 在当前状态下没有可用选项');
      return;
    }

    visible.forEach(function (choice) {
      var button = el('button', 'choice');
      button.type = 'button';
      appendRichText(button, choice.text, Session.nickname);
      button.addEventListener('click', function () { pickChoice(node, choice); });
      dom.choices.appendChild(button);
    });
  }

  /** text 节点：单按钮继续 */
  function renderContinue(node) {
    dom.choices.textContent = '';
    var button = el('button', 'choice', '继续');
    button.type = 'button';
    button.addEventListener('click', function () {
      if (Session.locked) { return; }
      Session.locked = true;
      goTo(node.next);
    });
    dom.choices.appendChild(button);
  }

  function pickChoice(node, choice) {
    if (Session.locked) { return; }
    Session.locked = true;

    applyEffects(choice.effects);
    Session.history.push({ nodeId: node.id, text: resolvePlaceholder(choice.text) });

    // 选项特效作用在「当前」场景：先播特效，再跳转。
    // 这样 jumpscare 要闪的字（例如「弃子」）还在屏幕上，不会闪了个空。
    if (choice.effect) {
      dom.choices.classList.add('is-busy');
      EffectManager.apply(choice.effect, { scene: dom.scene });
      var wait = Math.min(900, EffectManager.durationOf(choice.effect));
      setTimeout(function () {
        dom.choices.classList.remove('is-busy');
        goTo(choice.next);
      }, wait);
      return;
    }

    goTo(choice.next);
  }

  /* ───────────────────────── 结局 ───────────────────────── */

  /**
   * 拼接玩家选项文本：
   *   - 前一句已带句末标点（。！？!?…）时，直接接下一句，不再补分隔符；
   *   - 否则用「；」连接；
   *   - 收尾去掉多余的「。；，」等，保证整段只以一个句号结束。
   */
  function joinPicks(list) {
    var out = '';
    (list || []).forEach(function (raw) {
      var piece = String(raw == null ? '' : raw).trim();
      if (!piece) { return; }
      if (!out) { out = piece; return; }
      out += /[。！？!?…]$/.test(out) ? piece : '；' + piece;
    });

    out = out.replace(/[。．\.，,、；;\s]+$/, '');
    if (!out) { return ''; }
    return /[！？!?…]$/.test(out) ? out : out + '。';
  }

  function showEnding(node) {
    dom.scene.hidden = true;
    dom.choices.hidden = true;
    dom.ending.hidden = false;
    dom.ending.textContent = '';

    var index = (Data.balance && Data.balance.endingIndex) || {};
    var meta = index[node.endingId] || {};
    var line = meta.line || (String(node.endingId || '').charAt(0) === 'B' ? 'B' : 'A');
    var caps = (Data.balance && Data.balance.limits && Data.balance.limits[line]) || {};

    // 壹 · 最终总数值（含进度条）
    var blockStats = endingBlock('壹 · 最终总数值');
    Object.keys(caps).forEach(function (key) {
      var value = Number(Session.state[key]) || 0;
      var cap = Number(caps[key]) || 0;
      var cells = progressCells(value, cap);

      var row = el('div', 'stat');
      var label = el('span', 'stat__name', variableLabel(key));
      var bar = el('span', 'stat__bar');
      for (var i = 0; i < 10; i++) {
        var cell = el('i');
        if (i < cells) { cell.className = 'on'; }
        bar.appendChild(cell);
      }
      var num = el('span', 'stat__num', value + ' / ' + cap);

      row.appendChild(label);
      row.appendChild(bar);
      row.appendChild(num);
      blockStats.appendChild(row);
    });

    // 贰 · 词条 & 判词
    var blockVerdict = endingBlock('贰 · 词条 & 判词');
    var dedication = el('p', 'ending__dedication');
    dedication.textContent = '——致 ' + (Session.nickname || DEFAULT_NAME);
    blockVerdict.appendChild(dedication);
    blockVerdict.appendChild(el('p', 'ending__title', '【' + (node.title || node.endingId) + '】'));
    var verdict = el('div', 'verdict');
    (node.verdict || []).forEach(function (lineText) {
      verdict.appendChild(el('p', null, lineText));
    });
    blockVerdict.appendChild(verdict);

    // 叁 · 分支拼接 + 结局正文 + 变体
    var blockStory = endingBlock('叁 · 你眼中的剧本');

    // 破题句：以昵称开头，正文里仍保留“你”作人称
    var intro = el('p', 'recap recap--intro');
    intro.appendChild(document.createTextNode('这是 '));
    intro.appendChild(document.createTextNode(Session.nickname || DEFAULT_NAME));
    intro.appendChild(document.createTextNode(' 在这九州留下的唯一一条路：'));
    blockStory.appendChild(intro);

    var picks = joinPicks(Session.history.map(function (item) { return item.text; }));
    if (picks) {
      var recap = el('p', 'recap');
      appendRichText(recap, picks, Session.nickname);
      blockStory.appendChild(recap);
    }
    renderParagraphs(blockStory, node.body, Session.nickname);

    (node.variants || []).forEach(function (variant) {
      if (!variant || !testCondition(variant.condition, Session.state)) { return; }
      var variantText = el('p', 'variant');
      appendRichText(variantText, variant.text, Session.nickname);
      blockStory.appendChild(variantText);
    });

    if (node.early === true) {
      blockStory.appendChild(el('p', 'ending__stop', '你的故事到此为止。'));
    }

    // 肆 · 暗线（红字斜体）
    var blockHidden = endingBlock('肆 · 暗线（游玩时所不知）');
    var hiddenParagraph = el('p');
    var hiddenEm = el('em', 'dark-line');
    appendPlainText(hiddenEm, escapeHTML((Session.nickname || DEFAULT_NAME) + '，如果你当时知道……'));
    appendPlainText(hiddenEm, escapeHTML(node.hiddenLine || ''));
    hiddenParagraph.appendChild(hiddenEm);
    blockHidden.appendChild(hiddenParagraph);

    // 再开一局
    var actions = el('div', 'ending__actions');
    var again = el('button', 'btn btn--primary', '再开一局');
    again.type = 'button';
    again.addEventListener('click', function () {
      clearSave();
      window.location.reload();
    });
    actions.appendChild(again);
    dom.ending.appendChild(actions);
  }

  function endingBlock(title) {
    var section = el('section', 'ending__block');
    section.appendChild(el('h2', 'ending__heading', title));
    dom.ending.appendChild(section);
    return section;
  }

  function variableLabel(key) {
    var meta = (Data.balance && Data.balance.variables && Data.balance.variables[key]) || {};
    return meta.label ? meta.label + ' · ' + key : key;
  }

  /* ───────────────────────── 跳转 ───────────────────────── */

  function goTo(nodeId, hops) {
    var chain = hops || 0;
    if (chain > MAX_AUTO_HOPS) {
      fatal('自动节点跳转层数过多，疑似成环：' + nodeId);
      return;
    }
    var node = Data.byId[nodeId];
    if (!node) {
      fatal('节点不存在：' + nodeId);
      return;
    }

    // auto 节点：按 choices 顺序取第一个条件命中的分支，绝不渲染选项
    if (node.type === 'choice' && node.auto === true) {
      var picked = null;
      for (var i = 0; i < (node.choices || []).length; i++) {
        if (testConditions(node.choices[i].conditions, Session.state)) {
          picked = node.choices[i];
          break;
        }
      }
      if (!picked) {
        fatal('自动判定节点没有命中分支：' + nodeId);
        return;
      }
      applyEffects(picked.effects);
      goTo(picked.next, chain + 1);
      return;
    }

    renderNode(node);
  }

  function fatal(message) {
    console.error('[Engine] ' + message);
    dom.ending.hidden = true;
    dom.scene.hidden = false;
    dom.choices.hidden = false;
    dom.scene.textContent = '';
    dom.scene.appendChild(el('p', 'fatal', message));
  }

  /* ───────────────────────── 启动 ───────────────────────── */

  function cacheDom() {
    dom.boot = document.getElementById('boot');
    dom.bootActions = document.getElementById('bootActions');
    dom.bootError = document.getElementById('bootError');
    dom.nicknameInput = document.getElementById('nicknameInput');
    dom.btnStart = document.getElementById('btnStart');
    dom.btnContinue = document.getElementById('btnContinue');
    dom.app = document.getElementById('app');
    dom.hudName = document.getElementById('hudName');
    dom.hudChapter = document.getElementById('hudChapter');
    dom.btnRestart = document.getElementById('btnRestart');
    dom.stage = document.getElementById('stage');
    dom.scene = document.getElementById('scene');
    dom.choices = document.getElementById('choices');
    dom.ending = document.getElementById('ending');
  }

  function fetchJSON(url) {
    return fetch(url).then(function (response) {
      if (!response.ok) { throw new Error(url + ' 读取失败（HTTP ' + response.status + '）'); }
      return response.json();
    });
  }

  function loadData() {
    return Promise.all([
      fetchJSON(DATA_URLS.story),
      fetchJSON(DATA_URLS.initialState),
      fetchJSON(DATA_URLS.balance)
    ]).then(function (result) {
      return { story: result[0], initial: result[1], balance: result[2] };
    });
  }

  function showBootError(message) {
    dom.bootError.textContent = message;
    dom.bootError.hidden = false;
    dom.bootActions.hidden = true;
  }

  function revealBoot() {
    var save = loadSave();
    setTimeout(function () {
      dom.boot.classList.add('is-open');
      dom.bootActions.hidden = false;
      if (save && Data.byId[save.nodeId]) { dom.btnContinue.hidden = false; }
      try { dom.nicknameInput.focus(); } catch (error) { /* 忽略 */ }
    }, 1400);
  }

  function enterGame() {
    dom.boot.classList.add('is-gone');
    dom.app.hidden = false;
    dom.hudName.textContent = '「' + Session.nickname + '」';
  }

  function startNewGame() {
    var raw = dom.nicknameInput.value.trim().slice(0, MAX_NAME_LENGTH);
    Session.nickname = raw || DEFAULT_NAME;   // 原样保存，渲染时统一转义
    Session.state = freshState();
    Session.history = [];
    Session.locked = false;
    enterGame();
    goTo(Data.story.start);
  }

  function continueGame() {
    var save = loadSave();
    if (!save || !Data.byId[save.nodeId]) {
      showBootError('没有可用的存档。');
      return;
    }
    Session.nickname = save.nickname || DEFAULT_NAME;
    Session.state = freshState();
    if (save.state) {
      Object.keys(save.state).forEach(function (key) {
        if (typeof save.state[key] === 'number') { Session.state[key] = save.state[key]; }
      });
    }
    Session.history = Array.isArray(save.history) ? save.history : [];
    Session.locked = false;
    enterGame();
    goTo(save.nodeId);
  }

  function bindEvents() {
    dom.btnStart.addEventListener('click', startNewGame);
    dom.btnContinue.addEventListener('click', continueGame);
    dom.nicknameInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { startNewGame(); }
    });
    dom.btnRestart.addEventListener('click', function () {
      if (window.confirm('重开会清空本局进度，确定？')) {
        clearSave();
        window.location.reload();
      }
    });
  }

  function init() {
    cacheDom();
    EffectManager.init();
    bindEvents();

    loadData().then(function (result) {
      Data.story = result.story;
      Data.initial = (result.initial && result.initial.initialState) || {};
      Data.balance = result.balance;
      Data.byId = Object.create(null);
      (Data.story.nodes || []).forEach(function (node) { Data.byId[node.id] = node; });

      Session.state = freshState();
      revealBoot();
    }).catch(function (error) {
      console.error('[DataLoader] ' + error.message);
      showBootError(
        '数据读取失败：' + error.message + '\n' +
        '如果是 file:// 打开，浏览器会拦截 fetch。请用本地服务器运行：\n' +
        '  在项目根目录执行 python -m http.server 8000\n' +
        '  再访问 http://localhost:8000/'
      );
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
