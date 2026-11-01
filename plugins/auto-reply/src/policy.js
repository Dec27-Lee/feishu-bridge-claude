'use strict';

// 策略的解析与判定。
//
// 这是插件的「大脑」：给定一条策略和此刻观察到的会话事实，判断触不触发。
// 刻意不碰文件、不碰网络——所以自测能直接喂事实进来，把每条判据钉死。
//
// 一条策略 = **一句自动回复 + 一组触发条件**。任意一个条件命中就发这句话：
//
//   {
//     "reply": "会话刚才卡住了，继续完成任务",  // 触发后原样发进窗口
//     "enabled": true,
//     "triggers": [
//       { "when": "stopped", "match": [
//           { "mode": "prefix",   "text": "API Error:" },
//           { "mode": "contains", "text": "reasoning unavailable" } ] },
//       { "when": "stopped", "afterSeconds": 900 },
//       { "when": "busy", "busySeconds": 1800 }
//     ]
//   }
//
// 为什么是这个形状（改之前先看这一段）：
//   · 回复内容属于**策略**，不属于单个条件。人通常想表达的是「这几种情况下都回同一句话」，
//     把回复挂在每条条件上，同一句话要抄好几遍，改一处漏一处。
//   · 「怎么比对」跟着**每一条匹配文本**走，不是整组共用一个。否则「开头是 API Error」
//     和「包含 rate limit」没法同时写在一条条件里——用户要么去写正则，要么拆成两个条件。
//   · 匹配文本可以整组不填：那种条件只看时机（安静太久、跑太久），不看它说了什么。
//   · 只有两种时机：**这一轮结束了**（可能要求再等 N 秒）和**还在跑**。
//     曾经把「结束后安静很久」单列成 `idle`，但它和 `stopped` 的判定只差一个时间比较
//     ——「结束之后过 N 秒」而已。合成一个 `when` + `afterSeconds` 少一个概念，
//     也不会再出现「同一件事到底该选哪个」的疑问。
//   · 条件之间是「或」，与策略之间也是「或」：策略从上往下扫，先命中的那条生效。

const MODES = new Set(['prefix', 'contains', 'regex']);
// 时机只有两种。「结束之后等 N 秒」不是一个独立时机，是 stopped 的一个参数。
const WHENS = new Set(['stopped', 'busy']);
const LEGACY_WHENS = { idle: '曾经是「结束后一直没动静」，现在用 when=stopped + afterSeconds' };

function normText(t) {
  return String(t || '').replace(/\r\n/g, '\n').trim();
}

// 条件的匹配文本统一成 [{ mode, text }]，去掉空行。
// 空行不算配置错误——界面上「再加一条」先落一行空的，用户没填就当没写。
function matchItems(t) {
  const list = Array.isArray(t && t.match) ? t.match : [];
  return list
    .filter((m) => m && typeof m === 'object' && typeof m.text === 'string' && m.text.trim())
    .map((m) => ({ mode: MODES.has(m.mode) ? m.mode : 'prefix', text: m.text.trim() }));
}

// 一个触发条件是否合法。返回错误串；合法返回 null。
function triggerProblem(t) {
  if (!t || typeof t !== 'object') return '触发条件不是对象';
  const when = t.when === undefined ? 'stopped' : t.when;
  if (LEGACY_WHENS[when]) return `when="${when}" ${LEGACY_WHENS[when]}`;
  if (!WHENS.has(when)) return `when 只能是 ${[...WHENS].join(' / ')}，实际 ${JSON.stringify(t.when)}`;
  if (when === 'stopped' && t.afterSeconds !== undefined
    && !(typeof t.afterSeconds === 'number' && t.afterSeconds >= 0)) {
    return 'afterSeconds 必须是 0 或更大的秒数（0 或留空 = 这一轮一结束就判）';
  }
  if (when === 'busy' && !(Number(t.busySeconds) > 0)) return 'when=busy 时必须填 busySeconds（秒）';
  // busy 时这一轮还没结束，手边只有**上一轮**的最后一句——拿它比对必然不是用户想要的。
  // 界面上这个字段在那儿是藏起来的，手写配置写进来了就明确报错，而不是悄悄按错的语义跑。
  if (when === 'busy' && matchItems(t).length) {
    return 'when=busy 时不能填匹配文本：这一轮还没结束，没有「最后一句」可比';
  }
  if (t.match !== undefined) {
    if (!Array.isArray(t.match)) return 'match 必须是一组 { mode, text }';
    for (let i = 0; i < t.match.length; i += 1) {
      const m = t.match[i];
      if (!m || typeof m !== 'object' || Array.isArray(m)) {
        return `第 ${i + 1} 条匹配文本要写成 { mode, text }`;
      }
      if (m.mode !== undefined && !MODES.has(m.mode)) {
        return `第 ${i + 1} 条匹配文本的 mode 只能是 ${[...MODES].join(' / ')}`;
      }
      if (m.text !== undefined && typeof m.text !== 'string') {
        return `第 ${i + 1} 条匹配文本的 text 必须是字符串`;
      }
    }
  }
  return null;
}

// 一条策略是否合法。写错的策略不能「悄悄不生效」——用户改完以为生效了，
// 其实一条都没命中；启动时会把这些错误逐条写进日志。
function problem(p) {
  if (!p || typeof p !== 'object') return '策略不是对象';
  if (typeof p.reply !== 'string' || !p.reply.trim()) return '自动回复内容不能为空';
  if (!Array.isArray(p.triggers) || !p.triggers.length) return '至少要配一个触发条件';
  for (let i = 0; i < p.triggers.length; i += 1) {
    const e = triggerProblem(p.triggers[i]);
    if (e) return `第 ${i + 1} 个触发条件：${e}`;
  }
  return null;
}

function textMatches(trigger, text) {
  const items = matchItems(trigger);
  if (!items.length) return true;           // 不填匹配文本 = 这类时机一律触发
  const t = normText(text);
  if (!t) return false;
  return items.some(({ mode, text: m }) => {
    if (mode === 'prefix') return t.toLowerCase().startsWith(m.toLowerCase());
    if (mode === 'contains') return t.toLowerCase().includes(m.toLowerCase());
    try {
      return new RegExp(m).test(t);         // regex 模式下这一行就是正则源
    } catch (_) {
      return false;                         // 正则写错当作不命中，别卡住其他条件
    }
  });
}

// 单个条件是否命中。facts（由 watcher 采）：
//   text          本轮最后一句 assistant 正文
//   busy          还在跑吗
//   idleSeconds   安静了多久
//   busySeconds   这一轮跑了多久
function triggerHits(trigger, f) {
  const when = trigger.when === undefined ? 'stopped' : trigger.when;

  if (when === 'stopped') {
    if (f.busy) return null;                // 正在跑的一轮不算「停下」
    // afterSeconds：结束之后再等这么多秒才判。0 / 不填 = 一结束就判，
    // 也就等价于原来单列的「结束就触发」。安静时间由采集层给出（转录最后一行 + 状态翻 idle 的时间）。
    const need = Number(trigger.afterSeconds) || 0;
    // 只在要求等的时候才看时间：need=0 时不该因为「安静 0 秒」这种边界掉链子
    // （采集层没有时间字段时也会是 undefined，拿去比大小永远为假）。
    if (need > 0 && !(Number(f.idleSeconds) >= need)) return null;
    if (!textMatches(trigger, f.text)) return null;
    return need > 0
      ? `本轮已结束并安静 ${Math.round(f.idleSeconds)} 秒，${describeMatch(trigger)}`
      : `本轮已结束，${describeMatch(trigger)}`;
  }

  // busy：还在跑，且已经跑了足够久。这一段给「长任务里补一句话」用——
  // 消息会进窗口的输入队列，等当前这一轮结束就接上，不会打断它。
  const need = Number(trigger.busySeconds) || 0;
  if (!f.busy) return null;
  if (!(Number(f.busySeconds) >= need)) return null;
  if (!textMatches(trigger, f.text)) return null;
  return `已跑 ${Math.round(f.busySeconds)} 秒，${describeMatch(trigger)}`;
}

// 返回 { policy, trigger, why } 或 null。策略从上往下，先命中的生效；
// 同一条策略内的条件也从上往下。
function decide(policies, facts) {
  const f = facts || {};
  const list = Array.isArray(policies) ? policies : [];
  for (const p of list) {
    if (!p || p.enabled === false) continue;
    if (problem(p)) continue;               // 写错的跳过，不影响其他策略
    for (const t of p.triggers) {
      const why = triggerHits(t, f);
      if (why) return { policy: p, trigger: t, why };
    }
  }
  return null;
}

const MODE_LABEL = { prefix: '回复以', contains: '回复包含', regex: '回复匹配正则' };

// 日志里的说法：同一种比对方式合并成一句，不同的各自成段。
// 「回复以「A」、「B」 之一、回复包含「C」」
function describeMatch(t) {
  const items = matchItems(t);
  if (!items.length) return '未限定内容';
  const groups = [];
  for (const it of items) {
    const g = groups.find((x) => x.mode === it.mode);
    if (g) g.texts.push(it.text);
    else groups.push({ mode: it.mode, texts: [it.text] });
  }
  return groups.map((g) => {
    const body = g.texts.map((x) => `「${x}」`).join('、');
    return `${MODE_LABEL[g.mode] || '回复匹配'}${body}${g.texts.length > 1 ? ' 之一' : ''}`;
  }).join('、');
}

function describeTrigger(t) {
  const when = t.when === undefined ? 'stopped' : t.when;
  if (when === 'busy') return `运行超过 ${t.busySeconds}s 且${describeMatch(t)}`;
  const after = Number(t.afterSeconds) || 0;
  return `${after > 0 ? `本轮结束并安静 ${after}s` : '本轮结束'} 且${describeMatch(t)}`;
}

// 给日志看的一行摘要
// 一行说清这条策略：什么情况下 → 发什么。回复本身就是策略的标题，不再单独起名字。
function summarize(p) {
  if (!p || typeof p !== 'object') return '（无效策略）';
  const conds = (Array.isArray(p.triggers) ? p.triggers : []).map(describeTrigger).join(' 或 ');
  return `${conds || '（无触发条件）'} → ${JSON.stringify(p.reply)}`;
}

module.exports = {
  decide, problem, triggerProblem, textMatches, triggerHits, summarize,
  normText, MODES, WHENS,
};
