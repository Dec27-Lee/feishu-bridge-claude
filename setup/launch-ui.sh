#!/bin/sh
# 双击入口共用的 shell 壳子。
#
# macOS 的「Feishu Bridge Claude.app」和 Linux 的「Feishu Bridge Claude.desktop」
# 都转到这里，与 Windows 的「Feishu Bridge Claude.exe」做同一件事：用 node 跑
# setup/launch-ui.js。
# 三个平台的分叉逻辑只写在 setup/launch-ui.js 里，壳子不重复判断。
#
# 本文件在 setup/ 下，往上两层是项目根。

DIR=$(cd "$(dirname "$0")/.." && pwd)

if [ ! -f "$DIR/setup/launch-ui.js" ]; then
  echo "找不到 setup/launch-ui.js（$DIR）" >&2
  exit 1
fi

# 从 Finder / 桌面环境双击起来的进程拿不到登录 shell 的 PATH：
# macOS 上只有 /usr/bin:/bin:/usr/sbin:/sbin，Homebrew（/opt/homebrew/bin）、
# nvm、volta、asdf 装的 node 一个都不在里面。不补的话会误报「没有找到 node」，
# 而用户明明在终端里 node -v 得好好的。跟 launch-claude.sh 里的处理是一个道理。
for d in /opt/homebrew/bin /usr/local/bin /usr/bin \
         "$HOME/.local/bin" "$HOME/.npm-global/bin" "$HOME/.volta/bin" \
         "$HOME/.asdf/shims" "$HOME/.fnm/aliases/default/bin" /snap/bin; do
  [ -d "$d" ] && PATH="$d:$PATH"
done
# nvm 不设固定入口，版本号在路径里，只能展开（倒序取不到就按 glob 顺序，能用就行）
for d in "$HOME"/.nvm/versions/node/*/bin; do
  [ -d "$d" ] && PATH="$d:$PATH"
done
export PATH

# 出错时得让人看见：双击场景没有终端，stderr 会消失得无影无踪。
alert() {
  if [ "$(uname -s)" = "Darwin" ]; then
    osascript -e "display alert \"$1\" message \"$2\"" >/dev/null 2>&1
  elif command -v notify-send >/dev/null 2>&1; then
    notify-send "$1" "$2" >/dev/null 2>&1
  elif command -v zenity >/dev/null 2>&1; then
    zenity --error --text="$1：$2" >/dev/null 2>&1
  fi
  echo "$1：$2" >&2
}

NODE=$(command -v node 2>/dev/null || true)
if [ -z "$NODE" ]; then
  alert "没有找到 node" "请先安装 Node.js 18 或以上（macOS 可用 brew install node），然后重新双击。"
  exit 1
fi

# 版本太低时 node 会直接语法报错退出，而双击场景看不到 stderr——
# 表现同样是「点了没反应」，这里先拦一下，把话说明白。
if ! "$NODE" -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' 2>/dev/null; then
  alert "node 版本太旧" "需要 Node.js 18 或以上，当前是 $("$NODE" -v 2>/dev/null)。"
  exit 1
fi

exec "$NODE" "$DIR/setup/launch-ui.js"
