'use strict';

// 会话事实采集：这个窗口此刻是不是在跑、跑了多久、安静了多久、最后说了什么。
//
// 数据全在磁盘上，**不需要 hook**：
//   ~/.claude/sessions/<pid>.json          实时状态（busy / idle）、状态更新时间
//   ~/.claude/projects/**/<sid>.jsonl      转录，本轮最后一句 assistant 正文
//   ~/.claude.json                         sessionId → cwd / socket 是另一处真相
//
// 为什么不靠 hook：hook 只在事件那一刻给快照，而「安静了 15 分钟」这件事
// 没有任何事件会告诉你——它只能靠定时看。所以采集放在插件服务里轮询。

const fs = require('fs');
const os = require('os');
const path = require('path');

const CLAUDE_HOME = process.env.FEISHU_CLAUDE_HOME || path.join(os.homedir(), '.claude');
const SESSIONS_DIR = process.env.FEISHU_CLAUDE_SESSIONS_DIR || path.join(CLAUDE_HOME, 'sessions');
const PROJECTS_DIR = process.env.FEISHU_CLAUDE_PROJECTS_DIR || path.join(CLAUDE_HOME, 'projects');

// 读转录尾部 2MB。一轮里工具调用密集时人打的那句话会被推得很远，窗口太小会漏。
const TAIL_BYTES = 2 * 1024 * 1024;

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(Number(pid), 0); return true; } catch (_) { return false; }
}

// 返回 Map<sessionId, { sessionId, pid, cwd, name, status, statusUpdatedAt }>。
// 同一 sessionId 可能有多条（/resume 残留），取状态时间最新的那条。
function liveSessions() {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(SESSIONS_DIR); } catch (_) { return out; }

  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    let reg;
    try { reg = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, n), 'utf8')); } catch (_) { continue; }
    const sid = reg && reg.sessionId;
    // 进程已退出的会话表会残留一阵子，用它判断「还在跑」是错的。
    if (!sid || !pidAlive(reg.pid)) continue;

    const prev = out.get(sid);
    if (prev && (prev.statusUpdatedAt || 0) >= (reg.statusUpdatedAt || 0)) continue;
    out.set(sid, {
      sessionId: sid,
      pid: reg.pid,
      cwd: reg.cwd || '',
      name: reg.name || '',
      status: reg.status || 'idle',
      statusUpdatedAt: reg.statusUpdatedAt || 0,
    });
  }
  return out;
}

function transcriptFile(sessionId) {
  try {
    for (const d of fs.readdirSync(PROJECTS_DIR)) {
      const p = path.join(PROJECTS_DIR, d, `${sessionId}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch (_) {}
  return null;
}

// 转录尾部：返回 { lines, text(本轮最后一句正文), lastTs(最后一条记录的时间) }。
// 只读尾部而不是整份：有的转录上百 MB，每 5 秒整读一次会把磁盘打满。
function tail(sessionId) {
  const file = transcriptFile(sessionId);
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const start = Math.max(0, st.size - TAIL_BYTES);
  const len = st.size - start;
  if (len <= 0) return { lines: [], text: '', lastTs: st.mtimeMs };

  let text;
  try {
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
    text = buf.toString('utf8');
  } catch (_) {
    return null;
  }
  // 从行边界开始：尾部截出来第一行必然是半截 JSON
  if (start > 0) text = text.slice(text.indexOf('\n') + 1);

  const lines = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try { lines.push(JSON.parse(l)); } catch (_) {}
  }

  // 本轮的起点：最后一条「人打的」user 消息。
  //
  // 起点用来界定「这一轮说的话」，但**不能**让它挡住取正文：实测有的转录尾部
  // 根本没有能认出来的人消息（/compact 之后、纯后台任务、压缩摘要之后），
  // 那时 begin 会停在文件最前面，而窗口最后一句就在尾部几行——如果在
  // [begin, 末尾] 这个区间从左往右找不到（尾部窗口比这一轮短），正文就空着，
  // 结果是「明明看到报错却什么都不触发」。所以扫到 begin 还没找到，就从尾部
  // 再扫一遍整段尾部。
  let begin = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (isHumanUser(lines[i])) { begin = i; break; }
  }

  const sayFrom = (from) => {
    for (let i = lines.length - 1; i >= from; i -= 1) {
      const d = lines[i];
      if (!d || d.type !== 'assistant' || d.isSidechain) continue;
      // 不同版本的产物行形态不一样：`message.content` 是块数组，
      // 但也有 `message` 直接是字符串的。只认数组会漏掉后者。
      const c = d.message && d.message.content;
      let t = '';
      if (typeof c === 'string') t = c.trim();
      else if (Array.isArray(c)) {
        t = c.filter((x) => x && x.type === 'text' && typeof x.text === 'string')
          .map((x) => x.text).join('\n').trim();
      }
      // 只有 thinking 块的行不算「说了什么」——那是推理，不是正文
      if (t) return t;
    }
    return '';
  };

  // 再往前兜一次底：本轮起点就在尾部附近、但这一轮只有工具调用没有正文时，
  // 从尾部整段再扫一遍。这个兜底**必须有**——判断它的方式是把这行删掉，
  // 然后在真实会话上跑：尾部认不出人消息时正文会整个空掉，策略永远不触发。
  const say = sayFrom(begin) || sayFrom(0);

  let lastTs = 0;
  for (const d of lines) {
    if (!d || !d.timestamp) continue;
    const t = Date.parse(d.timestamp);
    if (Number.isFinite(t)) lastTs = Math.max(lastTs, t);
  }
  return { lines, text: say, lastTs: lastTs || st.mtimeMs };
}

function isHumanUser(d) {
  if (!d || d.type !== 'user' || d.isCompactSummary) return false;
  const c = d.message && d.message.content;
  if (Array.isArray(c) && c.some((x) => x && (x.type === 'tool_result' || x.type === 'image'))) return false;
  const t = typeof c === 'string' ? c
    : Array.isArray(c) ? c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '';
  const s = String(t || '').trim();
  if (!s) return false;
  return !/^<(system-reminder|local-command|command-name|task-notification)/.test(s);
}

// 把一个活会话翻成策略判据。
//   busySeconds  这一轮持续了多久（status=busy 时从 statusUpdatedAt 算）
//   idleSeconds  安静了多久（本轮结束后到此刻）
function facts(sess, now = Date.now()) {
  const t = tail(sess.sessionId);
  const busy = sess.status === 'busy';
  const since = sess.statusUpdatedAt || now;
  return {
    sessionId: sess.sessionId,
    busy,
    text: t ? t.text : '',
    lastTs: t ? t.lastTs : 0,
    busySeconds: busy ? Math.max(0, (now - since) / 1000) : 0,
    idleSeconds: busy ? 0 : Math.max(0, (now - Math.max(t ? t.lastTs : 0, since)) / 1000),
  };
}

module.exports = { liveSessions, transcriptFile, tail, facts, pidAlive };
