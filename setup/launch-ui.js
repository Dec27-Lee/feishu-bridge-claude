'use strict';

// 双击打开配置页。
//
// 三个平台的壳子（Windows 的 exe、macOS 的 .app、Linux 的 .desktop）都只做一件事：
// 用 node 跑这个文件。判断逻辑全部在这里，壳子里不重复写——否则三份逻辑迟早走样。
//
//   node setup/launch-ui.js                 已经在跑就打开它，没跑就起一个再打开
//   node setup/launch-ui.js --no-open       只起服务，不开浏览器
//   node setup/launch-ui.js --dry-run       只打印打算做什么（自测用）
//   node setup/launch-ui.js --idle-exit 0   起的服务不自动退出
//
// 为什么先找「已经在跑的」：配置页每次启动都会换令牌，地址是新的。用户双击第二次时
// 再起一个进程只会多出一个孤儿服务，不如把手上那个打开。

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const LIB = require('../kernel/lib');
const ENTRY = path.join(__dirname, 'config-ui.js');
const STATE_FILE = path.join(LIB.DATA_DIR, 'config-ui.json');
const LOG_FILE = path.join(LIB.LOG_DIR, 'launch-ui.log');

const ARGS = process.argv.slice(2);
const has = (f) => ARGS.includes(f);
const val = (f, d) => {
  const i = ARGS.indexOf(f);
  return i >= 0 && ARGS[i + 1] !== undefined ? ARGS[i + 1] : d;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 双击启动时没有终端，出了问题必须留下痕迹，不然就是「点了没反应」
function say(msg) {
  console.log(msg);
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch (_) {}
}

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) { return null; }
}

function alive(pid) {
  if (!pid) return false;
  try { return !!require('../platform').pidAlive(pid); } catch (_) {
    try { process.kill(pid, 0); return true; } catch (_) { return false; }
  }
}

// 端口真的在听才算数：进程号会被系统复用，只看 pid 活着可能打开一个打不开的地址
function listening(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => { sock.destroy(); resolve(true); });
    sock.setTimeout(timeoutMs, () => { sock.destroy(); resolve(false); });
    sock.on('error', () => resolve(false));
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const c = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true, windowsHide: true });
    c.on('error', () => {});
    c.unref();
  } catch (_) {}
}

// 找一台 Chromium 系浏览器。找到就用「应用窗口」模式打开：
// 没有地址栏、没有标签页，桌面看到的是一个独立窗口，不会混进你已有的浏览器标签里。
// 找不到就退回系统默认浏览器——不能因为挑不到浏览器就打不开配置页。
function chromiumCandidates() {
  if (process.platform === 'win32') {
    const roots = [process.env['PROGRAMFILES'] || 'C:/Program Files',
      process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)',
      process.env.LOCALAPPDATA || ''];
    const names = [
      ['Microsoft/Edge/Application/msedge.exe'],
      ['Google/Chrome/Application/chrome.exe'],
    ];
    const out = [];
    for (const [rel] of names) {
      for (const r of roots) if (r) out.push(path.join(r, rel));
    }
    // winget / 自定义安装位置的兜底
    out.push('msedge.exe', 'chrome.exe');
    return out;
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }
  return ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'];
}

// 候选里挑一个真实存在的。spawn 一个不存在的路径不会同步抛，
// 只会异步 error，那时候已经没法回退了——所以先在这里确认。
function resolveChromium() {
  for (const bin of chromiumCandidates()) {
    if (path.isAbsolute(bin)) {
      if (fs.existsSync(bin)) return bin;
      continue;
    }
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    try {
      const r = spawnSync(cmd, [bin], { encoding: 'utf8', windowsHide: true });
      const hit = r.status === 0 ? (r.stdout || '').split(/\r?\n/)[0].trim() : '';
      if (hit && fs.existsSync(hit)) return hit;
    } catch (_) {}
  }
  return null;
}

// 屏幕可用区域（含任务栏/Dock 之外的部分），返回逻辑像素。
// 只管「大致多大」：拿不到就退回固定尺寸，不能因为量不到屏幕就打不开。
function screenWorkArea() {
  try {
    if (process.platform === 'win32') {
      const ps = '[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea | '
        + 'ForEach-Object { "$($_.Width) $($_.Height) $($_.X) $($_.Y)" }';
      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `Add-Type -AssemblyName System.Windows.Forms; ${ps}`],
      { encoding: 'utf8', timeout: 6000, windowsHide: true });
      const m = (r.stdout || '').match(/(\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)/);
      if (m) return { w: +m[1], h: +m[2], x: +m[3], y: +m[4] };
    } else if (process.platform === 'darwin') {
      const r = spawnSync('osascript',
        ['-e', 'tell application "Finder" to get bounds of window of desktop'],
        { encoding: 'utf8', timeout: 6000 });
      const m = (r.stdout || '').match(/(-?\d+),\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)/);
      if (m) return { x: +m[1], y: +m[2], w: +m[3] - +m[1], h: +m[4] - +m[2] };
    } else {
      const r = spawnSync('xrandr', ['--current'], { encoding: 'utf8', timeout: 6000 });
      const m = (r.stdout || '').match(/connected\s+(?:primary\s+)?(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/);
      if (m) return { w: +m[1], h: +m[2], x: +m[3], y: +m[4] };
    }
  } catch (_) {}
  return null;
}

// 窗口多大：按屏幕的比例算，而不是写死像素。
//
// 高度取可用高度的 62%，大屏封顶 832；宽度按屏幕宽度取（约 39%），与高度无关。
//   4K / 32 寸  → 998×832
//   1080p       → 880×645
//   1366×768    → 880×600（高度下限）
// 宽高比落在 1.2–1.5，是个横向的文档窗口：配置项一行一条，横着排比竖着堆更好读。
function windowBox() {
  const work = screenWorkArea() || { w: 1680, h: 1050, x: 0, y: 0 };
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  // 先给屏幕留点边，别贴着边开；再按比例取大小，最后各方向都夹一次。
  const frame = { w: work.w - 40, h: work.h - 60 };
  const h = Math.round(clamp(work.h * 0.62, Math.min(600, frame.h), Math.min(832, frame.h)));
  // 宽度**不从高度乘出来**：高度收下来之后 h*0.97 会掉到 880 的下限，
  // 顺带把窗口也削窄一截——那正是上一版刚调好的宽度。这里直接按屏幕宽度取，
  // 与高度解耦，改高度不会牵动宽度。
  const w = Math.round(clamp(work.w * 0.39, Math.min(880, frame.w), Math.min(1100, frame.w)));
  return {
    w, h,
    x: work.x + Math.round((work.w - w) / 2),
    y: work.y + Math.round((work.h - h) / 2),
  };
}

// 关掉用这个 profile 的浏览器进程。
//
// 为什么要杀：Edge/Chrome 关掉最后一个窗口后**进程还会留在后台**，这时再 --app 启动
// 只是把请求交给老进程，`--window-size` 被直接丢掉、窗口按老尺寸复原——改默认尺寸
// 永远不生效，看起来就像「设置没起作用」。这个 profile 是启动器自己建的（data/app-window），
// 里面没有任何用户数据，按路径精确匹配着杀，不会碰你日常用的浏览器。
function stopAppBrowser(profileDir) {
  try {
    if (process.platform === 'win32') {
      const ps = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' or Name='chrome.exe'" | `
        + `Where-Object { $_.CommandLine -like '*${profileDir.replace(/'/g, "''")}*' } | `
        + 'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps],
        { encoding: 'utf8', timeout: 15000, windowsHide: true });
    } else {
      spawnSync('pkill', ['-f', profileDir], { timeout: 10000 });
    }
  } catch (_) {}
}

// 抹掉「上次窗口在哪、多大」这一条记录，让 --window-size / --window-position 生效。
// 只动这一个键，profile 里别的（还有缓存、设置）都不碰。
function resetWindowPlacement(profileDir) {
  const pref = path.join(profileDir, 'Default', 'Preferences');
  try {
    const j = JSON.parse(fs.readFileSync(pref, 'utf8'));
    if (j && j.browser && j.browser.app_window_placement) {
      delete j.browser.app_window_placement;
      fs.writeFileSync(pref, JSON.stringify(j), 'utf8');
    }
  } catch (_) {}   // 文件不存在 / 浏览器正在跑（写进去也会被覆盖）都算了
}

// 上次关窗时如果停在最小化、或者被挪到屏幕外，Chromium 下次会照原样还原：
// 任务栏里有进程，屏幕上什么都没有——又是「双击了没反应」。
// 这种记录清掉，让它按默认尺寸重新开；「正常大小」和「最大化」两种照旧记住。
// 返回是否改过文件（自测要断言）。
function dropBadPlacement(profileDir) {
  const pref = path.join(profileDir, 'Default', 'Preferences');
  let j;
  try { j = JSON.parse(fs.readFileSync(pref, 'utf8')); } catch (_) { return false; }
  const all = j && j.browser && j.browser.app_window_placement;
  if (!all) return false;

  let changed = false;
  for (const key of Object.keys(all)) {
    const p = all[key] || {};
    const state = String(p.window_state || 'normal');
    const b = p.bounds || {};
    const offScreen = Number(b.left) < -1000 || Number(b.top) < -1000;
    const tooSmall = Number(b.width) < 300 || Number(b.height) < 200;
    if (state === 'minimized' || offScreen || tooSmall) {
      delete all[key];
      changed = true;
    }
  }
  if (!changed) return false;
  if (!Object.keys(all).length) delete j.browser.app_window_placement;
  try { fs.writeFileSync(pref, JSON.stringify(j), 'utf8'); } catch (_) { return false; }
  return true;
}

// Chromium 给应用窗口的任务栏图标取自**页面 favicon 的 16px 帧**，再由 Windows
// 放大到 48——实测：只把 16 帧换成一张测试图，任务栏就跟着变了；换成再清晰的 48 帧，
// 任务栏纹丝不动。所以无论图标文件多高清，任务栏看到的都是 16px 放大三倍。
//
// 窗口出来之后用 Win32 把 ICON_BIG/SMALL 换成 logo.ico 里真正的 48px，任务栏就清楚了。
// 换图标的那点活由 window-icon.exe 干（install --build 编译出来）：HICON 属于创建它的
// 进程，设完就退出的话窗口图标会立刻失效，所以它要一直活着，等窗口关掉再自己退。
// 只在 Windows 上有这个问题（mac 的 .app、Linux 的 .desktop 各有自己的图标来源），
// 拿不到 exe 就算了——图标糊不影响功能。
function polishWindowIcon(pid) {
  if (process.platform !== 'win32' || !pid) return;
  const helper = path.join(ROOT, 'platform', 'win32', 'window-icon.exe');
  const ico = path.join(ROOT, 'platform', 'win32', 'logo.ico');
  if (!fs.existsSync(helper) || !fs.existsSync(ico)) return;
  // 标题从页面里读，不在两个地方各写一遍；读不到就只按 pid 找
  let title = '';
  try {
    const html = fs.readFileSync(path.join(__dirname, 'config-ui', 'page.html'), 'utf8');
    const m = html.match(/<title>([^<]*)<\/title>/i);
    if (m) title = m[1].trim();
  } catch (_) {}
  try {
    const c = spawn(helper, [String(pid), title, ico], {
      stdio: 'ignore', detached: true, windowsHide: true,
    });
    c.on('error', () => {});
    c.unref();
  } catch (_) {}
}

function openAppWindow(url) {
  const bin = resolveChromium();
  if (!bin) return false;
  const box = windowBox();

  // **必须给这个窗口一个自己的配置目录**。浏览器已经在跑的时候，新起的进程只是把
  // 请求转交给老进程，`--window-size` / `--window-position` 会被直接丢掉（实测：
  // 传 900×700 开出来还是上次的大小）。给它独立 profile 才会真的起一个新的浏览器
  // 进程，尺寸才生效；顺带这个窗口也和你日常浏览互不干扰。
  // 之后你手动拖过的大小会被这个 profile 记住，下次照旧。
  const profileDir = path.join(LIB.DATA_DIR, 'app-window');
  try { fs.mkdirSync(profileDir, { recursive: true }); } catch (_) {}

  // Chromium 会把窗口上次的尺寸记在这个 profile 里，**记着的位置会盖过 --window-size**：
  // 改了默认尺寸，重开还是老样子。所以只在「想要的尺寸变了」时把记忆清掉；
  // 没变就留着，用户自己拖过的大小照样记住。
  const sizeFile = path.join(LIB.DATA_DIR, 'app-window-size.json');
  let last = null;
  try { last = JSON.parse(fs.readFileSync(sizeFile, 'utf8')); } catch (_) {}
  if (!last || last.w !== box.w || last.h !== box.h) {
    // 先把还在后台驻留的旧进程收掉，否则下面的清理和尺寸参数都不会生效
    stopAppBrowser(profileDir);
    resetWindowPlacement(profileDir);
    try {
      fs.mkdirSync(LIB.DATA_DIR, { recursive: true });
      fs.writeFileSync(sizeFile, JSON.stringify({ w: box.w, h: box.h }), 'utf8');
    } catch (_) {}
  } else {
    // 尺寸没变：用户拖过的大小留着，但「最小化 / 跑出屏幕」这类记录要清掉，
    // 否则下次还原出来的是一扇看不见的窗口。
    dropBadPlacement(profileDir);
  }

  try {
    const c = spawn(bin, [
      `--app=${url}`,
      `--user-data-dir=${profileDir}`,
      `--window-size=${box.w},${box.h}`,
      `--window-position=${box.x},${box.y}`,
      '--no-first-run',
      '--no-default-browser-check',
      // 全新 profile 默认会把一堆用不上的东西装进来（Edge 光自带的 PDF 扩展就
      // 150MB+，实测一个空目录几分钟涨到 530MB）。配置页只有本地静态页面，
      // 这些网络与组件相关的功能一律关掉，profile 稳定在 20MB 上下。
      '--disable-extensions',
      '--disable-component-update',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-default-apps',
      '--no-service-autorun',
      '--disable-client-side-phishing-detection',
      '--disk-cache-size=10485760',
      // 注意：这里**不能**加 windowsHide: true。它会把这个子进程的 STARTUPINFO
      // 设成 SW_HIDE，而浏览器开着这个 profile 起第一个窗口时用的正是 SW_SHOWDEFAULT
      // ——窗口建出来了却是隐藏的，看起来像「双击没反应」。第二个窗口才会真的显示出来。
      // 浏览器本来就是 GUI 程序，也没有控制台窗口要藏。
    ], { stdio: 'ignore', detached: true });
    c.on('error', () => {});
    c.unref();
    polishWindowIcon(c.pid);
    say(`应用窗口 ${box.w}×${box.h} @ ${box.x},${box.y}`);
    return true;
  } catch (_) {
    return false;
  }
}

function report(action, url) {
  // --dry-run 的输出自测要读，所以固定成一行 JSON
  if (has('--dry-run')) console.log(JSON.stringify({ action, url }));
  else say(action === 'open' ? `配置页已经在跑，打开：${url}` : `配置页已启动：${url}`);
}

async function reuse() {
  const state = readState();
  if (!state || !state.url || !alive(state.pid)) return null;
  let port = 0;
  try { port = Number(new URL(state.url).port); } catch (_) {}
  if (!port || !(await listening(port))) return null;
  return state.url;
}

async function main() {
  const dry = has('--dry-run');

  const open = (url) => {
    if (dry || has('--no-open')) return;
    // 默认开一个独立的应用窗口；--browser 强制用普通浏览器标签页
    if (has('--browser') || !openAppWindow(url)) openBrowser(url);
  };

  const running = await reuse();
  if (running) {
    report('open', running);
    open(running);
    return 0;
  }

  if (dry) {
    report('start', '');
    return 0;
  }

  // 起一个：detached + unref，跟这个启动器进程的生死无关
  const args = [ENTRY, '--no-open'];
  const idle = val('--idle-exit', null);
  if (idle !== null) args.push('--idle-exit', String(idle));

  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
  } catch (e) {
    say(`启动失败：${e.message}`);
    return 1;
  }

  // 等它写出状态文件（要的是**这个新进程**写的，旧的可能还没清）
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    await sleep(150);
    const s = readState();
    if (s && s.pid === child.pid && s.url) {
      report('started', s.url);
      open(s.url);
      return 0;
    }
  }
  say('15 秒内没等到配置页就绪。看 logs/launch-ui.log 或手动运行 node setup/config-ui.js。');
  return 1;
}

// 被 require 时只导出工具函数，不执行启动流程（自测要单独验窗口尺寸的计算）
module.exports = { windowBox, screenWorkArea, resolveChromium, readState, reuse, dropBadPlacement };

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    say(`启动失败：${e.message}`);
    process.exit(1);
  });
}
