'use strict';

// 安装器。按「先展示、后确认、可回滚」的顺序改系统配置。
//
//   node setup/install.js                 交互式：逐项问你要不要做
//   node setup/install.js --yes           非交互：全部默认项直接做（给 AI 用）
//   node setup/install.js --dry-run       只打印将要改什么，一个字节都不写
//   node setup/install.js --hooks         只装 Claude Code hooks
//   node setup/install.js --cc-switch     只补 cc-switch 各服务商
//   node setup/install.js --build         只编译在场采样器
//   node setup/install.js --autostart     只装开机自启
//
// 设计原则：
//   - 每个写操作都先备份原文件（*.bak-<时间戳>），失败可手工还原
//   - 只增不删：往 settings.json 里加 hook，不动你已有的任何配置
//   - 幂等：重复跑不会重复添加

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

// 自测用：把「用户主目录」指到沙箱，避免动真实配置。
// 生产里不设这个变量，行为与直接用 os.homedir() 完全一致。
const HOME = process.env.FEISHU_INSTALL_HOME || os.homedir();
const ARGS = new Set(process.argv.slice(2));
const YES = ARGS.has('--yes');
const DRY = ARGS.has('--dry-run');
const ONLY = ['--hooks', '--cc-switch', '--build', '--autostart'].filter((a) => ARGS.has(a));
const want = (flag) => ONLY.length === 0 || ARGS.has(flag);

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);

function backup(file) {
  if (DRY || !fs.existsSync(file)) return null;
  const bak = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, bak);
  return bak;
}

function writeJson(file, obj) {
  if (DRY) return;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// 读 JSON 时剥掉 BOM。有些工具（含 Windows 上的编辑器）会写 BOM，
// JSON.parse 不认它——不剥的话，一份完全正常的 settings.json 会被判成
// 「解析失败」，安装器直接抛错退出。
function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
}

function say(msg) { console.log(msg); }
function step(msg) { console.log(`\n=== ${msg} ===`); }

async function confirm(question, def = true) {
  if (YES) return def;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = await new Promise((res) => rl.question(`${question} ${def ? '[Y/n]' : '[y/N]'} `, res));
  rl.close();
  const s = String(ans).trim().toLowerCase();
  if (!s) return def;
  return s === 'y' || s === 'yes';
}

// ---- 1. Claude Code hooks ----

function installHooks() {
  const file = path.join(HOME, '.claude', 'settings.json');
  let settings = {};
  if (fs.existsSync(file)) {
    try { settings = readJson(file); } catch (e) {
      throw new Error(`${file} 解析失败：${e.message}`);
    }
  }

  const hooksCfg = require('./hooks-config');
  const { settings: next, added, removed } = hooksCfg.mergeInto(settings);

  // crossSessionInbound 不在就补上：没有它窗口会拒收投递，而且毫无报错
  let inboundNote = '';
  if (next.crossSessionInbound !== 'accept') {
    inboundNote = `crossSessionInbound: ${next.crossSessionInbound || '（未设置）'} → "accept"`;
    next.crossSessionInbound = 'accept';
  }

  if (!added.length && !removed.length && !inboundNote) {
    say('  hooks 已是最新，无需改动');
    return true;
  }

  // 项目被移动过时，旧绝对路径的条目必须先摘掉再加入新的——
  // 否则每个事件会跑两遍：一遍报找不到文件，一遍正常工作。
  if (removed.length) {
    say('  将先移除本项目原有的 hook（路径可能已失效，或是旧位置）：');
    removed.forEach((r) => say(`    - ${r}`));
  }
  say('  将要添加：');
  added.forEach((a) => say(`    + ${a}`));
  if (inboundNote) say(`    ~ ${inboundNote}`);

  if (DRY) { say('  （--dry-run：未写入）'); return true; }

  const bak = backup(file);
  writeJson(file, next);
  say(`  已写入 ${file}`);
  if (bak) say(`  原文件备份：${bak}`);
  return true;
}

// ---- 2. cc-switch ----

// cc-switch 切换服务商时，会用库里的 settings_config 整体覆盖 settings.json。
// 所以每个 claude 服务商的配置里都必须带同一份 hooks——漏一个，切到它就全没了。
// 新版本已经去掉了「通用配置」入口，只能逐个改。
function installCcSwitch() {
  const dbFile = path.join(HOME, '.cc-switch', 'cc-switch.db');
  if (!fs.existsSync(dbFile)) {
    say('  未检测到 cc-switch，跳过');
    return true;
  }

  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch (_) {
    say('  当前 Node 版本没有 node:sqlite（需要 ≥ 22.5），跳过。');
    say('  可以手动在每个服务商的配置里加 hooks，内容见 setup/hooks-config.js 的 HOOKS。');
    return false;
  }

  const hooksCfg = require('./hooks-config');
  const db = new DatabaseSync(dbFile);
  const rows = db.prepare("SELECT id, name, settings_config FROM providers WHERE app_type='claude'").all();

  const todo = [];
  for (const r of rows) {
    let sc;
    try { sc = JSON.parse(r.settings_config) || {}; } catch (_) { continue; }
    if (hooksCfg.installed(sc)) continue;
    todo.push({ id: r.id, name: r.name, next: hooksCfg.mergeInto(sc).settings });
  }

  if (!todo.length) {
    say(`  全部 ${rows.length} 个 claude 服务商都已带 hooks，无需改动`);
    db.close();
    return true;
  }

  say(`  共 ${rows.length} 个 claude 服务商，其中 ${todo.length} 个缺 hooks：`);
  todo.forEach((t) => say(`    + ${t.name || t.id}`));

  if (DRY) { say('  （--dry-run：未写入）'); db.close(); return true; }

  const bak = backup(dbFile);
  const update = db.prepare('UPDATE providers SET settings_config = ? WHERE id = ? AND app_type = ?');
  const tx = db.prepare('BEGIN');
  try {
    tx.run();
    for (const t of todo) update.run(JSON.stringify(t.next), t.id, 'claude');
    db.prepare('COMMIT').run();
    say(`  已更新 ${todo.length} 个服务商`);
    if (bak) say(`  数据库备份：${bak}`);
  } catch (e) {
    try { db.prepare('ROLLBACK').run(); } catch (_) {}
    throw e;
  } finally {
    db.close();
  }
  return true;
}

// ---- 3. 编译在场采样器 ----

function buildPresence() {
  const platform = require('../platform');
  if (platform.name !== 'win32') {
    // macOS / Linux 的采样器是随仓库分发的 shell 脚本，不需要编译
    const sh = path.join(ROOT, 'platform', platform.name, 'presence.sh');
    if (fs.existsSync(sh)) {
      say(`  ${platform.name} 用 ${path.relative(ROOT, sh)}（shell 脚本，无需编译）`);
      if (platform.name === 'linux') {
        say('  提示：空闲时长依赖 xprintidle（多数发行版需 apt/dnf install x11-utils 或 xprintidle）');
      }
      return true;
    }
    say(`  ${platform.name} 暂无采样器实现，跳过（判定会退化为「一律推卡片」）`);
    return true;
  }

  const src = path.join(ROOT, 'platform', 'win32', 'presence.cs');
  const out = path.join(ROOT, 'platform', 'win32', 'presence.exe');
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) {
    say(`  已是最新：${out}`);
    return true;
  }

  const csc = path.join(process.env.WINDIR || 'C:/Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!fs.existsSync(csc)) {
    say(`  找不到 csc.exe（${csc}）。Windows 自带 .NET Framework，通常在这个路径。`);
    say('  没有采样器不影响主体功能，只是提问/权限确认一律推卡片。');
    return false;
  }

  if (DRY) { say(`  （--dry-run：将执行 csc /out:${out} ${src}）`); return true; }

  const r = spawnSync(csc, ['/nologo', '/target:exe', `/out:${out}`, src], {
    encoding: 'utf8', timeout: 120000,
  });
  if (r.status !== 0) {
    say('  编译失败：');
    say(((r.stdout || '') + (r.stderr || '')).slice(0, 1500));
    return false;
  }
  say(`  已编译 ${out}`);
  return true;
}

// ---- 3b. 桌面启动器 ----
//
// 双击就能打开配置页。它不是一个独立的应用，只是一层壳：真正干活的是
// setup/launch-ui.js（起服务 / 复用已在跑的 / 开浏览器）。
// macOS 的 .app 和 Linux 的 .desktop 是随仓库分发的普通文件，不需要编译；
// Windows 想要「双击一个 exe 且不闪黑框」，就得编译成 winexe。
//
// 三个入口都放在**项目根目录**（Feishu Bridge Claude.exe / .app / .desktop）：
// 藏在 platform/win32/ 里正常人第一眼找不到，而它恰恰是「不装命令行也能用」的入口。
// 壳子自己向上找 setup/launch-ui.js 定位根目录，所以根部放一个就够了，不用再
// 额外做快捷方式——快捷方式存的是绝对路径，项目一挪就断，而壳子跟着目录走。
function buildLauncher() {
  const platform = require('../platform');
  const target = {
    win32: path.join(ROOT, 'Feishu Bridge Claude.exe'),
    darwin: path.join(ROOT, 'Feishu Bridge Claude.app'),
    linux: path.join(ROOT, 'Feishu Bridge Claude.desktop'),
  }[platform.name];

  if (!target) {
    say(`  ${platform.name} 暂无启动器，跳过（仍可 node setup/launch-ui.js）`);
    return true;
  }

  if (platform.name !== 'win32') {
    // .app 和 .desktop 是随仓库分发的普通文件，无需编译；但可执行位要补上——
    // 在 Windows 上提交的仓库带不了这个位（core.filemode=false），
    // clone 到 mac/Linux 之后必须自己 chmod 一次，否则双击毫无反应。
    // 共用的 setup/launch-ui.sh 也一样：.desktop 是用 sh 显式调它的，
    // 但从终端直接跑 ./setup/launch-ui.sh 时得有自己的执行位。
    const shared = path.join(ROOT, 'setup', 'launch-ui.sh');
    const execs = platform.name === 'darwin'
      ? [path.join(target, 'Contents', 'MacOS', 'run'), shared]
      : [target, shared];
    const missing = execs.filter((f) => !fs.existsSync(f));
    if (!fs.existsSync(target) || missing.length) {
      say(`  找不到 ${path.relative(ROOT, missing[0] || target)}`);
      return false;
    }
    if (!DRY) {
      for (const f of execs) {
        try { fs.chmodSync(f, 0o755); } catch (e) { say(`  chmod 失败：${e.message}`); return false; }
      }
    }
    say(`  无需编译：${path.relative(ROOT, target)}（已加可执行位，双击即可）`);

    // Linux 的 .desktop 只能按主题名找图标，所以把 PNG 放进用户图标目录。
    // 只写 ~/.local，不需要 sudo；放不进去也不影响使用。
    if (platform.name === 'linux') {
      // 新版 GNOME 光有执行位还不够，文件管理器会拦一句「不受信任的启动器」，
      // 双击没反应。这里顺手把 trusted 标记打上（没有 gio 就算了，不影响）。
      if (!DRY) {
        try { spawnSync('gio', ['set', target, 'metadata::trusted', 'true'], { timeout: 10000 }); } catch (_) {}
      }
      // 图标按尺寸放进对应的主题目录：GTK 是按目录名认尺寸的，把 512 的图塞进
      // 256x256/ 里，有些桌面会当成 256 那一档来处理（先缩一次再放），看着就是糊的。
      const home = process.env.HOME || '';
      const pairs = [
        ['platform/linux/logo.png', '512x512'],                 // 512
        ['setup/config-ui/icon.png', '256x256'],                // 256
      ];
      if (home) {
        for (const [rel, dir] of pairs) {
          const icon = path.join(ROOT, rel);
          if (!fs.existsSync(icon)) continue;
          const dest = path.join(home, '.local', 'share', 'icons', 'hicolor', dir, 'apps', 'feishu-bridge-config.png');
          if (DRY) { say(`  （--dry-run：将复制图标到 ${dest}）`); continue; }
          try {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(icon, dest);
            say(`  图标已安装：${dest}`);
          } catch (e) { say(`  图标复制失败（不影响使用）：${e.message}`); }
        }
      }
    }
    return true;
  }

  const src = path.join(ROOT, 'platform', 'win32', 'config-ui-launcher.cs');
  const ico = path.join(ROOT, 'platform', 'win32', 'logo.ico');
  const cscPath = () => path.join(process.env.WINDIR || 'C:/Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  // 图标也算「源码」：只比 .cs 的话，换了图标会一直说「已是最新」，exe 里还是旧图
  const newest = Math.max(...[src, ico].map((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0)));
  if (fs.existsSync(target) && fs.statSync(target).mtimeMs >= newest) {
    say(`  已是最新：${path.relative(ROOT, target)}`);
    if (fs.existsSync(cscPath())) buildWindowIconHelper(cscPath(), ico);
    return true;
  }
  const csc = cscPath();
  if (!fs.existsSync(csc)) {
    say(`  找不到 csc.exe，跳过。可手动运行 node setup/launch-ui.js。`);
    return false;
  }
  if (DRY) { say(`  （--dry-run：将执行 csc /target:winexe /out:${target} ${src}）`); return true; }

  const r = spawnSync(csc,
    ['/nologo', '/target:winexe', '/r:System.Windows.Forms.dll',
      `/win32icon:${ico}`, `/out:${target}`, src],
    { encoding: 'utf8', timeout: 120000 });
  if (r.status !== 0) {
    say('  编译失败：');
    say(((r.stdout || '') + (r.stderr || '')).slice(0, 1500));
    return false;
  }
  say(`  已编译 ${path.relative(ROOT, target)}`);

  // 顺带把「换窗口图标」的小助手编出来：Chromium 的任务栏图标固定按 16px favicon
  // 放大，只能等窗口出来后用 Win32 换成 logo.ico 里的 48px（细节见 launch-ui.js）。
  buildWindowIconHelper(csc, ico);
  return true;
}

// 图标助手：设完 ICON_BIG 要一直活着，所以是个独立进程，等窗口关掉自己退。
// 编不出来不影响配置页能不能用，只是任务栏图标回到 Chromium 那张糊的。
function buildWindowIconHelper(csc, ico) {
  const src = path.join(ROOT, 'platform', 'win32', 'window-icon.cs');
  const out = path.join(ROOT, 'platform', 'win32', 'window-icon.exe');
  if (!fs.existsSync(src)) return;
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) return;
  if (DRY) { say(`  （--dry-run：将编译 ${path.relative(ROOT, out)}）`); return; }

  const compile = () => spawnSync(csc, ['/nologo', '/target:winexe', `/win32icon:${ico}`, `/out:${out}`, src],
    { encoding: 'utf8', timeout: 120000 });
  let r = compile();
  // 配置页开着的时候这个助手还在跑，exe 被占用就写不进去（CS0016）。
  // 它随时会被重新拉起，直接关掉重编一次即可。
  if (r.status !== 0 && /CS0016/.test((r.stdout || '') + (r.stderr || ''))) {
    try {
      spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='window-icon.exe'\" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
      { timeout: 20000, windowsHide: true });
    } catch (_) {}
    r = compile();
  }
  if (r.status !== 0) {
    say('  图标助手编译失败（不影响使用）：');
    say(((r.stdout || '') + (r.stderr || '')).slice(0, 800));
    return;
  }
  say(`  已编译 ${path.relative(ROOT, out)}`);
}

// ---- 4. 开机自启 ----

function installAutostart() {
  const platform = require('../platform');
  const auto = platform.autostart || {};
  if (!auto.install) {
    say(`  ${platform.name} 暂无自启方案，跳过`);
    return true;
  }

  // auto.install 已经是绝对路径（由 platform/<os>/index.js 用 __dirname 拼好）
  const script = path.resolve(auto.install);
  if (!fs.existsSync(script)) {
    say(`  缺少 ${script}，跳过`);
    return false;
  }
  if (DRY) { say(`  （--dry-run：将执行 ${script}）`); return true; }

  // Windows 的 .ps1 要用 powershell 跑，类 Unix 的 .sh 用 bash 跑
  const isPs = /\.ps1$/i.test(script);
  const cmd = isPs ? 'powershell.exe' : 'bash';
  const args = isPs ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script] : [script];
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 90000, windowsHide: true });
  say(((r.stdout || '') + (r.stderr || '')).trim() || `  已执行 ${script}`);
  return r.status === 0;
}

// ---- 主流程 ----

async function main() {
  say(`feishu-bridge-claude 安装器${DRY ? '（dry-run）' : ''}`);
  say(`项目目录：${ROOT}`);

  const results = [];

  if (want('--hooks')) {
    step('1. Claude Code hooks');
    try {
      const ok = await (YES || DRY ? Promise.resolve(true) : confirm('把 hook 写入 ~/.claude/settings.json？')) && installHooks();
      results.push(['hooks', ok]);
    } catch (e) { say(`  失败：${e.message}`); results.push(['hooks', false]); }
  }

  if (want('--cc-switch')) {
    step('2. cc-switch 各服务商');
    say('  切换服务商时 cc-switch 会用库里的配置整体覆盖 settings.json，');
    say('  所以每个服务商都要带同一份 hooks，否则切到哪个就丢哪个。');
    if (YES || DRY || await confirm('逐个补齐？')) {
      try { results.push(['cc-switch', installCcSwitch()]); }
      catch (e) { say(`  失败：${e.message}`); results.push(['cc-switch', false]); }
    }
  }

  if (want('--build')) {
    step('3. 在场采样器');
    try { results.push(['build', buildPresence()]); }
    catch (e) { say(`  失败：${e.message}`); results.push(['build', false]); }

    step('3b. 桌面启动器（双击打开配置页）');
    try { results.push(['launcher', buildLauncher()]); }
    catch (e) { say(`  失败：${e.message}`); results.push(['launcher', false]); }
  }

  if (want('--autostart')) {
    step('4. 开机自启');
    if (YES || DRY || await confirm('安装开机自启？')) {
      try { results.push(['autostart', installAutostart()]); }
      catch (e) { say(`  失败：${e.message}`); results.push(['autostart', false]); }
    }
  }

  step('结果');
  for (const [k, ok] of results) say(`  ${ok ? '✓' : '✗'} ${k}`);
  if (DRY) say('\n这是 dry-run，什么都没写。去掉 --dry-run 再跑一次才会真正执行。');
  else say('\n下一步：node setup/check.js 复查，然后 node kernel/index.js 启动。');
}

main().catch((e) => { console.error(e); process.exit(1); });
