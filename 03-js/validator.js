/*!
 * 《两般心 · 地脉篇》数据校验器
 * 文件：03-js/validator.js
 * 用法：
 *   浏览器：打开根目录 validator.html，页面自动读取 01-data/*.json；
 *           若浏览器以 file:// 打开且禁止 fetch，则手动选择三个 JSON 文件。
 *   Node  ：在项目根目录执行 node 03-js/validator.js
 *
 * 校验项：id 重复 / next 不存在 / start 不存在 / 结局不可达 / 变量未声明 /
 *         choice 少于 1 / text 为空 / 结局缺 verdict、body、hiddenLine。
 * 统计  ：每个结局的可达路径数、每个数值的实际最小 / 最大值、变体命中数，并可导出 CSV。
 *
 * ── 条件 DSL ──────────────────────────────────────────────
 * choices[].conditions 与 endings[].variants[].condition 均使用同一套写法。
 * conditions 为数组，数组内每一条都成立，才算成立（AND）。
 *
 * 1) 比较：{"寒": {">": "悯"}}        左键必须是已声明变量；
 *           {"察": {">=": 8}}         右值可为数字，或另一个已声明变量名；
 *           运算符仅支持 > >= < <= == !=。
 * 2) 差值：{"absDiff": {"寒": "悯", "lte": 1}}  表示 |寒 - 悯| <= 1；
 *           比较符仅支持 lt / lte / gt / gte / eq，数值写在比较符上。
 * 3) 所有变量必须在 01-data/initialState.json 的 initialState 中声明。
 * ────────────────────────────────────────────────────────
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.Validator = api;
  }
  if (typeof module !== 'undefined' && typeof require === 'function' && require.main === module) {
    var fs = require('fs');
    var path = require('path');
    var dir = path.join(__dirname, '..', '01-data');
    var read = function (name) { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); };
    var report = api.validate(read('story.json'), read('initialState.json'), read('balance.json'));
    api.printReport(report);
    process.exitCode = report.errors.length ? 1 : 0;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var NODE_TYPES = ['text', 'choice', 'ending'];
  var CMP = {
    '>': function (a, b) { return a > b; },
    '>=': function (a, b) { return a >= b; },
    '<': function (a, b) { return a < b; },
    '<=': function (a, b) { return a <= b; },
    '==': function (a, b) { return a === b; },
    '!=': function (a, b) { return a !== b; }
  };
  var ABS = {
    lt: function (d, n) { return d < n; },
    lte: function (d, n) { return d <= n; },
    gt: function (d, n) { return d > n; },
    gte: function (d, n) { return d >= n; },
    eq: function (d, n) { return d === n; }
  };
  var MAX_PATHS = 2000000;
  var MAX_DEPTH = 500;

  function issue(code, message, extra) {
    var out = { code: code, message: message };
    if (extra) { Object.keys(extra).forEach(function (k) { out[k] = extra[k]; }); }
    return out;
  }

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function resolveOperand(value, state) {
    if (typeof value === 'number' && isFinite(value)) { return value; }
    if (typeof value === 'string' && has(state, value)) { return state[value]; }
    throw new Error('未声明的操作数：' + value);
  }

  function evalCondition(cond, state) {
    if (!cond || typeof cond !== 'object' || Array.isArray(cond)) {
      throw new Error('条件必须是对象');
    }
    var keys = Object.keys(cond);
    if (keys.length !== 1) {
      throw new Error('条件对象只能有一个键：' + JSON.stringify(cond));
    }
    var key = keys[0];
    if (key === 'absDiff') {
      var spec = cond.absDiff;
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new Error('absDiff 的条件体必须是对象');
      }
      var opKey = Object.keys(spec).filter(function (k) { return has(ABS, k); })[0];
      if (!opKey) { throw new Error('absDiff 缺少比较符（lt/lte/gt/gte/eq）'); }
      // 兼容 {"寒":"悯","lte":1}：非比较符的键是变量名，其字符串值若是已声明变量，则是配对的另一个变量
      var vars = [];
      Object.keys(spec).forEach(function (k) {
        if (has(ABS, k)) { return; }
        if (vars.indexOf(k) < 0) { vars.push(k); }
        if (typeof spec[k] === 'string' && vars.indexOf(spec[k]) < 0) { vars.push(spec[k]); }
      });
      if (vars.length !== 2) { throw new Error('absDiff 需要且只需要两个变量'); }
      var a = resolveOperand(vars[0], state);
      var b = resolveOperand(vars[1], state);
      return ABS[opKey](Math.abs(a - b), spec[opKey]);
    }
    var body = cond[key];
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('比较条件格式应为 {"变量": {">": 值}}');
    }
    var ops = Object.keys(body);
    if (ops.length !== 1 || !has(CMP, ops[0])) {
      throw new Error('不支持的比较符：' + ops.join(','));
    }
    return CMP[ops[0]](resolveOperand(key, state), resolveOperand(body[ops[0]], state));
  }

  function evalAll(conds, state) {
    if (!Array.isArray(conds) || conds.length === 0) { return true; }
    return conds.every(function (c) { return evalCondition(c, state); });
  }

  function applyEffects(state, effects) {
    var next = {};
    Object.keys(state).forEach(function (k) { next[k] = state[k]; });
    if (effects && typeof effects === 'object') {
      Object.keys(effects).forEach(function (k) {
        next[k] = (typeof next[k] === 'number' ? next[k] : 0) + effects[k];
      });
    }
    return next;
  }

  function numericOperands(cond) {
    var out = [];
    if (!cond || typeof cond !== 'object' || Array.isArray(cond)) { return out; }
    var keys = Object.keys(cond);
    if (keys.length !== 1) { return out; }
    var key = keys[0];
    if (key === 'absDiff') {
      var spec = cond.absDiff || {};
      var opKey = Object.keys(spec).filter(function (k) { return has(ABS, k); })[0];
      if (opKey && typeof spec[opKey] === 'number') { out.push(spec[opKey]); }
      return out;
    }
    var body = cond[key];
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      Object.keys(body).forEach(function (op) {
        if (typeof body[op] === 'number') { out.push(body[op]); }
      });
    }
    return out;
  }

  function conditionVars(cond) {
    var out = [];
    if (!cond || typeof cond !== 'object' || Array.isArray(cond)) { return out; }
    var keys = Object.keys(cond);
    if (keys.length !== 1) { return out; }
    var key = keys[0];
    if (key === 'absDiff') {
      var spec = cond.absDiff || {};
      Object.keys(spec).forEach(function (k) {
        if (has(ABS, k)) { return; }
        if (out.indexOf(k) < 0) { out.push(k); }
        if (typeof spec[k] === 'string' && out.indexOf(spec[k]) < 0) { out.push(spec[k]); }
      });
      return out;
    }
    out.push(key);
    var body = cond[key];
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      Object.keys(body).forEach(function (op) {
        if (typeof body[op] === 'string') { out.push(body[op]); }
      });
    }
    return out;
  }

  function validate(story, initialData, balance) {
    var errors = [];
    var warnings = [];
    var initial = (initialData && initialData.initialState) || {};
    var declared = Object.keys(initial);
    var byId = new Map();
    var nodeList = (story && Array.isArray(story.nodes)) ? story.nodes : [];
    var thresholdSet = null;
    if (balance && balance.thresholds) {
      thresholdSet = {};
      Object.keys(balance.thresholds).forEach(function (line) {
        var group = balance.thresholds[line] || {};
        Object.keys(group).forEach(function (k) {
          if (typeof group[k] === 'number') { thresholdSet[group[k]] = true; }
        });
      });
    }

    if (!story || typeof story !== 'object' || Array.isArray(story)) {
      errors.push(issue('STORY_INVALID', 'story.json 无法解析或根结构不是对象'));
      return { errors: dedupe(errors), warnings: warnings, info: emptyInfo(declared) };
    }
    if (!Array.isArray(story.nodes)) {
      errors.push(issue('NODES_INVALID', 'story.nodes 必须是数组'));
    }
    if (!declared.length) {
      errors.push(issue('INITIAL_EMPTY', 'initialState.json 的 initialState 没有声明任何变量'));
    }

    nodeList.forEach(function (n) {
      if (!n || typeof n !== 'object' || Array.isArray(n)) {
        errors.push(issue('NODE_INVALID', '存在非对象节点'));
        return;
      }
      var id = n.id;
      if (typeof id !== 'string' || !id) {
        errors.push(issue('NODE_ID_MISSING', '存在缺少 id 的节点'));
        return;
      }
      if (byId.has(id)) {
        errors.push(issue('DUPLICATE_ID', '节点 id 重复：' + id, { nodeId: id }));
      } else {
        byId.set(id, n);
      }
      if (!n.chapter) {
        warnings.push(issue('CHAPTER_MISSING', '节点 ' + id + ' 缺少 chapter', { nodeId: id }));
      }
      if (NODE_TYPES.indexOf(n.type) < 0) {
        errors.push(issue('NODE_TYPE_BAD', '节点 ' + id + ' 的 type 非法：' + n.type, { nodeId: id }));
      }
    });

    if (typeof story.start !== 'string' || !story.start) {
      errors.push(issue('START_MISSING', 'story.start 缺失'));
    } else if (!byId.has(story.start)) {
      errors.push(issue('START_NOT_FOUND', 'start 指向的节点不存在：' + story.start));
    }

    function checkEffects(effects, where) {
      if (effects === undefined) { return; }
      if (!effects || typeof effects !== 'object' || Array.isArray(effects)) {
        errors.push(issue('EFFECTS_SHAPE', where + ' 的 effects 必须是对象', { where: where }));
        return;
      }
      Object.keys(effects).forEach(function (k) {
        if (declared.indexOf(k) < 0) {
          errors.push(issue('VAR_UNDECLARED', where + ' 的 effects 使用了未声明变量：' + k, { where: where, variable: k }));
        }
        if (typeof effects[k] !== 'number' || !isFinite(effects[k]) || Math.floor(effects[k]) !== effects[k]) {
          errors.push(issue('EFFECT_NOT_INT', where + ' 的 effects.' + k + ' 必须是整数增量', { where: where }));
        }
      });
    }

    function checkConditions(conds, where) {
      if (conds === undefined) { return; }
      if (!Array.isArray(conds)) {
        errors.push(issue('CONDITIONS_SHAPE', where + ' 的 conditions 必须是数组', { where: where }));
        return;
      }
      conds.forEach(function (cond, i) {
        var vars = conditionVars(cond);
        if (!vars.length) {
          errors.push(issue('CONDITION_SHAPE', where + ' 第 ' + i + ' 条条件无法解析：' + JSON.stringify(cond), { where: where }));
          return;
        }
        vars.forEach(function (v) {
          if (declared.indexOf(v) < 0) {
            errors.push(issue('VAR_UNDECLARED', where + ' 的条件使用了未声明变量：' + v, { where: where, variable: v }));
          }
        });
        if (thresholdSet) {
          numericOperands(cond).forEach(function (n) {
            if (!has(thresholdSet, n)) {
              warnings.push(issue('THRESHOLD_NOT_IN_BALANCE', where + ' 的条件阈值 ' + n + ' 未出现在 balance.thresholds 中', { where: where }));
            }
          });
        }
        try {
          evalCondition(cond, initial);
        } catch (e) {
          errors.push(issue('CONDITION_INVALID', where + ' 第 ' + i + ' 条条件非法：' + e.message, { where: where }));
        }
      });
    }

    byId.forEach(function (n, id) {
      if (n.type === 'text') {
        if (!n.text || !String(n.text).trim()) {
          errors.push(issue('TEXT_EMPTY', '节点 ' + id + ' 的 text 为空', { nodeId: id }));
        }
        if (!n.next) {
          errors.push(issue('TEXT_NEXT_MISSING', 'text 节点 ' + id + ' 缺少 next', { nodeId: id }));
        } else if (!byId.has(n.next)) {
          errors.push(issue('NEXT_NOT_FOUND', '节点 ' + id + ' 的 next 不存在：' + n.next, { nodeId: id }));
        }
        return;
      }

      if (n.type === 'choice') {
        if (!n.text || !String(n.text).trim()) {
          errors.push(issue('TEXT_EMPTY', '节点 ' + id + ' 的 text 为空', { nodeId: id }));
        }
        if (!Array.isArray(n.choices) || n.choices.length < 1) {
          errors.push(issue('CHOICES_EMPTY', '节点 ' + id + ' 的 choices 少于 1 个', { nodeId: id }));
          return;
        }
        n.choices.forEach(function (c, i) {
          var where = id + '.choices[' + i + ']';
          if (!c || typeof c !== 'object' || Array.isArray(c)) {
            errors.push(issue('CHOICE_INVALID', where + ' 不是对象', { where: where }));
            return;
          }
          if (!c.text || !String(c.text).trim()) {
            errors.push(issue('CHOICE_TEXT_EMPTY', where + ' 的 text 为空', { where: where }));
          }
          if (!c.next) {
            errors.push(issue('NEXT_MISSING', where + ' 缺少 next', { where: where }));
          } else if (!byId.has(c.next)) {
            errors.push(issue('NEXT_NOT_FOUND', where + ' 的 next 不存在：' + c.next, { where: where }));
          }
          checkEffects(c.effects, where);
          checkConditions(c.conditions, where);
          if (c.unlock !== undefined && !Array.isArray(c.unlock)) {
            warnings.push(issue('UNLOCK_SHAPE', where + ' 的 unlock 应为字符串数组', { where: where }));
          }
        });
        if (n.auto === true) {
          var autoConds = n.choices.every(function (c) {
            return Array.isArray(c.conditions) && c.conditions.length > 0;
          });
          if (!autoConds) {
            warnings.push(issue('AUTO_NEEDS_CONDITIONS', 'auto 节点 ' + id + ' 存在无条件分支，请确认兜底顺序', { nodeId: id }));
          }
        }
        return;
      }

      if (n.type === 'ending') {
        if (!n.endingId) {
          errors.push(issue('ENDING_ID_MISSING', '结局节点 ' + id + ' 缺少 endingId', { nodeId: id }));
        }
        if (!n.title) {
          errors.push(issue('ENDING_TITLE_MISSING', '结局节点 ' + id + ' 缺少 title', { nodeId: id }));
        }
        if (!Array.isArray(n.verdict) || n.verdict.length === 0) {
          errors.push(issue('ENDING_VERDICT_MISSING', '结局节点 ' + id + ' 缺少 verdict', { nodeId: id }));
        } else if (n.verdict.length !== 4) {
          warnings.push(issue('ENDING_VERDICT_LEN', '结局节点 ' + id + ' 的 verdict 不是四句（当前 ' + n.verdict.length + ' 句）', { nodeId: id }));
        }
        if (!n.body || !String(n.body).trim()) {
          errors.push(issue('ENDING_BODY_MISSING', '结局节点 ' + id + ' 缺少 body', { nodeId: id }));
        }
        if (!n.hiddenLine || !String(n.hiddenLine).trim()) {
          errors.push(issue('ENDING_HIDDEN_MISSING', '结局节点 ' + id + ' 缺少 hiddenLine', { nodeId: id }));
        } else if (/<[a-zA-Z][^>]*>/.test(n.hiddenLine)) {
          warnings.push(issue('ENDING_HIDDEN_HTML', '结局节点 ' + id + ' 的 hiddenLine 含 HTML 标签，应为纯文本', { nodeId: id }));
        }
        if (n.variants !== undefined) {
          if (!Array.isArray(n.variants)) {
            errors.push(issue('VARIANTS_SHAPE', '结局节点 ' + id + ' 的 variants 必须是数组', { nodeId: id }));
          } else {
            n.variants.forEach(function (v, i) {
              var where = id + '.variants[' + i + ']';
              if (!v || typeof v !== 'object' || !v.condition || !v.text) {
                errors.push(issue('VARIANT_INVALID', where + ' 必须同时含 condition 与 text', { where: where }));
                return;
              }
              checkConditions([v.condition], where);
            });
          }
        }
      }
    });

    // ── 全路径枚举 ──
    var varStats = {};
    declared.forEach(function (k) { varStats[k] = { min: Infinity, max: -Infinity, samples: 0 }; });
    var pathsByEnding = {};
    var variantHits = {};
    var visited = new Set();
    var visitCounts = {};
    var totalPaths = 0;
    var aborted = false;

    function recordState(state) {
      declared.forEach(function (k) {
        var v = state[k];
        if (typeof v !== 'number' || !isFinite(v)) { return; }
        if (v < varStats[k].min) { varStats[k].min = v; }
        if (v > varStats[k].max) { varStats[k].max = v; }
        varStats[k].samples++;
      });
    }

    function walk(nodeId, state, stack, depth) {
      if (aborted) { return; }
      if (depth > MAX_DEPTH) {
        aborted = true;
        errors.push(issue('DEPTH_LIMIT', '路径深度超过 ' + MAX_DEPTH + '，疑似守卫不收敛'));
        return;
      }
      if (stack.indexOf(nodeId) >= 0) {
        errors.push(issue('CYCLE', '检测到环：' + stack.concat(nodeId).join(' → '), { nodeId: nodeId }));
        return;
      }
      var node = byId.get(nodeId);
      if (!node) { return; }
      visited.add(nodeId);
      visitCounts[nodeId] = (visitCounts[nodeId] || 0) + 1;
      recordState(state);

      if (node.type === 'ending') {
        totalPaths++;
        if (totalPaths > MAX_PATHS) {
          aborted = true;
          errors.push(issue('PATH_LIMIT', '可达路径数超过 ' + MAX_PATHS + '，已中止枚举'));
          return;
        }
        var eid = node.endingId || nodeId;
        pathsByEnding[eid] = (pathsByEnding[eid] || 0) + 1;
        (Array.isArray(node.variants) ? node.variants : []).forEach(function (v, i) {
          var hit = false;
          try { hit = evalCondition(v.condition, state); } catch (e) { hit = false; }
          if (hit) {
            var key = eid + '::' + i;
            variantHits[key] = (variantHits[key] || 0) + 1;
          }
        });
        return;
      }

      if (node.type === 'text') {
        if (node.next) { walk(node.next, state, stack.concat(nodeId), depth + 1); }
        return;
      }

      var choices = Array.isArray(node.choices) ? node.choices : [];
      var usable = [];
      choices.forEach(function (c, i) {
        var ok = true;
        var conds = Array.isArray(c.conditions) ? c.conditions : [];
        conds.forEach(function (cond) {
          if (!ok) { return; }
          try {
            if (!evalCondition(cond, state)) { ok = false; }
          } catch (e) {
            ok = false;
            errors.push(issue('CONDITION_EVAL', '节点 ' + nodeId + ' 选项 ' + i + ' 条件求值失败：' + e.message, { nodeId: nodeId }));
          }
        });
        if (ok) { usable.push(c); }
      });

      if (!usable.length) {
        errors.push(issue('NO_USABLE_CHOICE', '节点 ' + nodeId + ' 在当前状态下没有可用选项' + (node.auto ? '（auto 节点缺少兜底分支）' : ''), { nodeId: nodeId }));
        return;
      }

      if (node.auto === true) {
        var pick = usable[0]; // 按数组顺序取第一个命中项，不报错
        walk(pick.next, applyEffects(state, pick.effects), stack.concat(nodeId), depth + 1);
        return;
      }

      usable.forEach(function (c) {
        walk(c.next, applyEffects(state, c.effects), stack.concat(nodeId), depth + 1);
      });
    }

    if (story.start && byId.has(story.start)) {
      walk(story.start, applyEffects({}, initial), [], 0);
    }

    var endingNodes = [];
    var endingTitles = {};
    byId.forEach(function (n) {
      if (n.type === 'ending') {
        endingNodes.push(n);
        endingTitles[n.endingId || n.id] = n.title || '';
      }
    });
    endingNodes.forEach(function (n) {
      var eid = n.endingId || n.id;
      if (!pathsByEnding[eid]) {
        errors.push(issue('ENDING_UNREACHABLE', '结局 ' + eid + '（' + (n.title || n.id) + '）不可达', { nodeId: n.id }));
      }
    });
    byId.forEach(function (n, id) {
      if (!visited.has(id)) {
        warnings.push(issue('NODE_UNREACHABLE', '节点 ' + id + ' 未被任何路径经过', { nodeId: id }));
      }
    });

    var info = {
      declared: declared,
      start: story.start,
      nodeCount: nodeList.length,
      endingCount: endingNodes.length,
      totalPaths: totalPaths,
      pathsByEnding: pathsByEnding,
      endingTitles: endingTitles,
      visitCounts: visitCounts,
      variantHits: variantHits,
      varStats: varStats,
      visitedCount: visited.size,
      limits: (balance && balance.limits) || null
    };

    return { errors: dedupe(errors), warnings: dedupe(warnings), info: info };
  }

  function emptyInfo(declared) {
    var stats = {};
    declared.forEach(function (k) { stats[k] = { min: null, max: null, samples: 0 }; });
    return {
      declared: declared,
      start: null,
      nodeCount: 0,
      endingCount: 0,
      totalPaths: 0,
      pathsByEnding: {},
      endingTitles: {},
      visitCounts: {},
      variantHits: {},
      varStats: stats,
      visitedCount: 0,
      limits: null
    };
  }

  function dedupe(list) {
    var seen = {};
    var out = [];
    list.forEach(function (item) {
      var key = [item.code, item.message, item.nodeId || item.where || ''].join('|');
      if (!seen[key]) {
        seen[key] = true;
        out.push(item);
      }
    });
    return out;
  }

  function normalizeStats(info) {
    var out = {};
    Object.keys(info.varStats).forEach(function (k) {
      var s = info.varStats[k];
      out[k] = {
        min: s.min === Infinity ? null : s.min,
        max: s.max === -Infinity ? null : s.max,
        samples: s.samples
      };
    });
    return out;
  }

  function buildEndingCSV(report) {
    var info = report.info;
    var rows = [['endingId', 'title', 'reachable', 'pathCount', 'share']];
    var total = info.totalPaths || 0;
    var titles = info.endingTitles || {};
    Object.keys(titles).sort().forEach(function (eid) {
      var count = info.pathsByEnding[eid] || 0;
      rows.push([eid, titles[eid] || '', count > 0 ? 'YES' : 'NO', String(count), total ? (count / total).toFixed(4) : '0']);
    });
    return rows.map(function (r) {
      return r.map(function (cell) { return '"' + String(cell).replace(/"/g, '""') + '"'; }).join(',');
    }).join('\r\n');
  }

  function buildVarCSV(report) {
    var info = report.info;
    var stats = normalizeStats(info);
    var caps = pickCaps(info.limits);
    var rows = [['variable', 'min', 'max', 'cap', 'maxEqualsCap']];
    Object.keys(stats).forEach(function (k) {
      var s = stats[k];
      var cap = has(caps, k) ? caps[k] : '';
      var equal = (typeof cap === 'number' && s.max === cap) ? 'YES' : 'NO';
      rows.push([k, s.min === null ? '' : String(s.min), s.max === null ? '' : String(s.max), cap === '' ? '' : String(cap), equal]);
    });
    return rows.map(function (r) {
      return r.map(function (cell) { return '"' + String(cell).replace(/"/g, '""') + '"'; }).join(',');
    }).join('\r\n');
  }

  function pickCaps(limits) {
    var caps = {};
    if (!limits) { return caps; }
    Object.keys(limits).forEach(function (line) {
      Object.keys(limits[line]).forEach(function (k) {
        if (!has(caps, k)) { caps[k] = limits[line][k]; }
      });
    });
    return caps;
  }

  function printReport(report) {
    var info = report.info;
    var stats = normalizeStats(info);
    console.log('=== 《两般心 · 地脉篇》数据校验 ===');
    console.log('节点 ' + info.nodeCount + ' 个 / 结局 ' + info.endingCount + ' 个 / 可达路径 ' + info.totalPaths + ' 条');
    console.log('错误 ' + report.errors.length + ' 条 / 警告 ' + report.warnings.length + ' 条');
    console.log('');
    console.log('— 结局路径数 —');
    Object.keys(info.pathsByEnding).sort().forEach(function (eid) {
      var c = info.pathsByEnding[eid];
      var share = info.totalPaths ? (c / info.totalPaths * 100).toFixed(2) : '0.00';
      console.log('  ' + eid + '  ' + c + ' 条 (' + share + '%)');
    });
    if (info.visitCounts && info.visitCounts['A-JUDGE'] !== undefined) {
      console.log('');
      console.log('— 对账锚点 —');
      console.log('  进入第六章判定的状态数（A-JUDGE 访问数）：' + info.visitCounts['A-JUDGE']);
      if (info.visitCounts['A-Q13'] !== undefined) {
        console.log('  进入 Q13 阵前的状态数：' + info.visitCounts['A-Q13']);
      }
    }
    if (Object.keys(info.variantHits).length) {
      console.log('');
      console.log('— 变体命中数 —');
      Object.keys(info.variantHits).sort().forEach(function (k) {
        console.log('  ' + k + '  ' + info.variantHits[k] + ' 条');
      });
    }
    console.log('');
    console.log('— 数值实际区间 —');
    var caps = pickCaps(info.limits);
    Object.keys(stats).forEach(function (k) {
      var s = stats[k];
      var cap = has(caps, k) ? caps[k] : '-';
      var mark = (typeof cap === 'number' && s.max === cap) ? ' ✓' : '';
      console.log('  ' + k + '  ' + s.min + ' ~ ' + s.max + '（上限 ' + cap + '）' + mark);
    });
    if (report.errors.length) {
      console.log('');
      console.log('— 错误 —');
      report.errors.forEach(function (e) { console.log('  [' + e.code + '] ' + e.message); });
    }
    if (report.warnings.length) {
      console.log('');
      console.log('— 警告 —');
      report.warnings.forEach(function (w) { console.log('  [' + w.code + '] ' + w.message); });
    }
  }

  return {
    validate: validate,
    evalCondition: evalCondition,
    evalAll: evalAll,
    normalizeStats: normalizeStats,
    buildEndingCSV: buildEndingCSV,
    buildVarCSV: buildVarCSV,
    printReport: printReport
  };
});
