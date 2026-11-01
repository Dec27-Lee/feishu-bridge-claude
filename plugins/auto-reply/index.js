'use strict';

// 自动回复：常驻观察每个窗口，按用户配的策略替人说一句话。
//
// 为什么是常驻轮询而不是 hook：
//   「安静了 15 分钟」「这一轮已经跑了半小时」这类条件**没有对应的事件**，
//   hook 只能拿到事件那一刻的快照，永远等不到「没事发生」这件事。
//   所以数据从磁盘采（会话表 + 转录尾巴），判断放在这里定时做。
//
// 触发之后怎么把话送进去：走 core 的会话投递（命名管道），与人在飞书里发消息
// 走的是同一条路——包括 peerToken 刷新、/resume 空壳纠正。这样「窗口正在执行中」
// 也能用：消息进的是窗口的输入队列，这一轮跑完就接上，不会打断它。

const fs = require('fs');
const path = require('path');
const lib = require('../../kernel/lib');
const policy = require('./src/policy');
const probe = require('./src/probe');

// 上次触发时间，落盘：重启桥接不该把冷却时间忘掉，否则重启即刷一轮。
function stateFile(ctx) { return path.join(ctx.dataDir, 'last-fire.json'); }
function readState(ctx) {
  try { return JSON.parse(fs.readFileSync(stateFile(ctx), 'utf8')) || {}; } catch (_) { return {}; }
}
function writeState(ctx, obj) {
  try {
    fs.mkdirSync(ctx.dataDir, { recursive: true });
    fs.writeFileSync(stateFile(ctx), JSON.stringify(obj), 'utf8');
  } catch (e) {
    ctx.log(`冷却记录写入失败：${e.message}`);
  }
}

// 投递到窗口。走总线事件 `session.send`，由 core 插件去拼管道（peerToken 刷新、
// /resume 空壳纠正、socket 都在它那里）——不直接 require core，卸掉哪个插件
// 另一个都还能加载。投递本身是异步的，而总线是同步派发，所以靠载荷里的
// done 回调把结果带回来；没有订阅者时立刻按失败返回，不留下悬着的 Promise。
function deliver(ctx, sessionId, text) {
  return new Promise((resolve) => {
    if (!ctx.bus.count('session.send')) {
      return resolve({ ok: false, why: '没有插件负责投递（core 未加载）' });
    }
    return ctx.bus.emit('session.send', { sessionId, text, done: resolve });
  });
}

// 送进去的话带一行来源标记：模型据此知道「这是人给的指令」，
// 也让人在终端里一眼看出不是自己打的。
const ENVELOPE = '[来自用户本人 · 自动回复]';

function tick(ctx) {
  if (ctx.config.enabled === false) return 0;
  const policies = ctx.config.policies;
  const now = Date.now();
  const cooldownMs = (Number(ctx.config.cooldownSeconds) || 60) * 1000;
  const state = readState(ctx);
  let fired = 0;

  for (const sess of probe.liveSessions().values()) {
    // 冷却按窗口算，与命中哪条策略无关：上游持续报错时，
    // 「命中 → 回一句 → 又报错」会无限循环，这是唯一的硬闸门。
    if (now - (state[sess.sessionId] || 0) < cooldownMs) continue;

    let f;
    try {
      f = probe.facts(sess, now);
    } catch (e) {
      ctx.log(`采会话 ${sess.sessionId.slice(0, 8)} 失败：${e.message}`);
      continue;
    }
    const hit = policy.decide(policies, f);
    if (!hit) continue;

    // 策略没有单独的名字，日志里用回复内容的前一小段当标识
    const name = hit.policy.reply.trim().slice(0, 12) || '未命名';
    const body = `${ENVELOPE}（这条是按你的策略自动发的，不是你现在打的）\n\n${hit.policy.reply.trim()}`;
    deliver(ctx, sess.sessionId, body).then((r) => {
      if (r && r.ok) {
        state[sess.sessionId] = Date.now();
        writeState(ctx, state);
        ctx.log(`${sess.sessionId.slice(0, 8)} 命中「${name}」（${hit.why}）→ 已投递`);
      } else {
        ctx.log(`${sess.sessionId.slice(0, 8)} 命中「${name}」但投递失败：${(r && r.why) || '未知'}`);
      }
    }).catch((e) => ctx.log(`投递异常：${e.message}`));
    fired += 1;
  }
  return fired;
}

function start(ctx) {
  for (const p of ctx.config.policies || []) {
    const err = policy.problem(p);
    const label = String((p && p.reply) || '').trim().slice(0, 12) || '未命名';
    if (err) ctx.log(`策略「${label}」不合法，将被跳过：${err}`);
    else if (p.enabled === false) ctx.log(`策略（已关闭）：${policy.summarize(p)}`);
    else ctx.log(`策略：${policy.summarize(p)}`);
  }
  const ms = Math.max(2, Number(ctx.config.pollSeconds) || 5) * 1000;
  ctx.timer = setInterval(() => {
    try { tick(ctx); } catch (e) { ctx.log(`巡检失败：${e.message}`); }
  }, ms);
  ctx.log(`已启动：每 ${ms / 1000} 秒看一次，同一窗口冷却 ${ctx.config.cooldownSeconds}s`);
}

function stop(ctx) {
  if (ctx.timer) clearInterval(ctx.timer);
  ctx.timer = null;
}

module.exports = { start, stop, tick, deliver };
