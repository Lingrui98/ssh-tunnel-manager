# SSH Tunnel Manager

[English](README.en.md)

一个**零第三方依赖**、支持 **Windows / macOS / Linux** 的跨平台 SSH 端口转发守护程序与 Web 控制台。基于系统原生 `ssh -N -L` 构建，提供自动保活重连、端口占用进程归因、应用层探活以及开箱即用的可视化端口管理面板。

## 核心特性

- **跨平台零依赖**：纯 Node.js（≥ 18）单主程序实现，不依赖任何 npm 第三方包；针对 Windows（`netstat` / `taskkill`）、macOS（`lsof` / `netstat` / `ps`）与 Linux（`ss` / `lsof` / `netstat` / `ps`）分别做了原生端口监听检测与进程归因。
- **动态增删改端口**：在 Web 控制台或命令行随时新增、编辑、暂停/恢复、删除端口映射规则，自动保存至 `config.json` 并平滑重建 SSH 隧道。
- **开箱即用**：无需手写配置文件即可直接启动，首次打开控制台会提示填写目标 SSH 主机（自动读取 `~/.ssh/config` 主机别名供提示选择）。
- **四层保活与自愈**：
  - **SSH 协议保活**：默认开启 `ServerAliveInterval=15`、`ServerAliveCountMax=3`、`TCPKeepAlive=yes`。
  - **进程守护与指数退避**：SSH 异常退出时自动按 `2s → 5s → 10s → 20s → 30s → 60s` 退避重连，恢复后清零。
  - **进程级监听校验**：核对本地端口监听进程确认为本程序拉起的 `ssh` 子进程（通过进程组管理确保 Unix 端连同 `ProxyCommand` 一并清理）。
  - **局部降级与自动抢回**：`ExitOnForwardFailure=no` 保证单个端口被占用时不拖垮其余端口；控制台点名显示占用进程与 PID，占用释放后自动接回。
- **现代化 Web 控制台**：亮色/暗色主题切换、3 秒无感轮询、快速添加表单、单端口/全端口探活（HTTP `HEAD` / TCP 建连）、事件筛选与诊断信息。

---

## 1. 快速开始

### 通用命令行（Windows / macOS / Linux）

确保本机已安装 [Node.js](https://nodejs.org/) (≥ 18) 与 OpenSSH 客户端（`ssh`）：

```bash
git clone https://github.com/Lingrui98/ssh-tunnel-manager.git
cd ssh-tunnel-manager

# 方式一：直接启动并打开浏览器，在 Web 控制台完成主机与端口配置
node tunnel.js open

# 方式二：复制示例配置后启动
cp config.example.json config.json   # Windows CMD: copy config.example.json config.json
# 编辑 config.json 中的 host 与 ports
node tunnel.js start
```

启动后访问 **http://127.0.0.1:47654/** 即可打开 Web 控制台。

### 平台快捷入口

- **Windows**：
  - 命令行封装：`scripts\windows\tunnel.cmd start`、`scripts\windows\tunnel.cmd status`
  - 桌面图标生成（PowerShell）：
    ```powershell
    powershell -ExecutionPolicy Bypass -File scripts\windows\create-shortcut.ps1
    ```
    会在桌面生成 `SSH Tunnel Manager.lnk`，双击即可静默拉起守护进程并打开控制台（失败时弹窗显示原因并可一键查看日志）。
- **macOS**：
  - 赋予执行权限后可双击 `scripts/macos/open-dashboard.command` 直接启动并打开面板：
    ```bash
    chmod +x scripts/macos/open-dashboard.command
    ```
- **Linux**：
  - 使用封装脚本：
    ```bash
    chmod +x scripts/linux/ssh-tunnel.sh
    ./scripts/linux/ssh-tunnel.sh open
    ```

---

## 2. 命令行一览

| 命令 | 说明 |
| --- | --- |
| `start` | 后台常驻启动（detached 守护进程），就绪后返回 |
| `open` | 确保守护进程运行，并用系统默认浏览器打开 Web 控制台 |
| `run` | 前台运行，日志打印到标准输出（适合调试或系统服务托管） |
| `status [--json]` | 查询实时状态；守护进程未运行时读取落盘快照并标记 `stale` |
| `check [--remote]` | 一次性探活；加 `--remote` 可通过 SSH 检查远端监听端口 |
| `restart` | 重启 SSH 隧道（守护进程不退出，不计入失败退避） |
| `stop` | 停止守护进程并释放所有本地端口 |
| `ports` | 查看已配置的端口映射列表（含暂停状态与备注） |
| `add <端口\|本地:远端>` | 新增端口映射（支持 `--label`、`--tcp`、`--http`、`--remote-host`） |
| `remove <本地端口>` | 移除端口映射（别名 `rm` / `del`） |
| `logs [-n 50]` | 查看最近日志（默认 50 行） |
| `help` | 查看帮助信息 |

常用参数：`--host <主机>`、`--ports <列表>`、`--bind <地址>`、`--control-port <端口>`、`--interval <毫秒>`、`--label <备注>`、`--tcp` / `--http`、`--remote-host <地址>`、`--config <文件>`。

示例：

```bash
node tunnel.js add 8080 --label "Web UI"
node tunnel.js add 15432:5432 --tcp --label "PostgreSQL"
node tunnel.js remove 8080
node tunnel.js status
```

---

## 3. HTTP 控制接口

控制服务默认仅监听 `127.0.0.1:47654`：

| 端点 | 说明 |
| --- | --- |
| `GET /` | 交互式 Web 控制台（`dashboard.html`） |
| `GET /status` | 完整运行状态 JSON（端口状态、配置、计数器、事件、SSH 输出） |
| `GET /healthz` | 健康探针：`healthy` 返回 `200`，其余状态返回 `503` |
| `GET /api/config` | 获取当前连接配置（`host`、`bind`、`probeMode`、`file` 等） |
| `PUT / PATCH /api/config` | 更新目标 SSH 主机、本地绑定地址或默认探测方式并持久化 |
| `GET /api/ssh-hosts` | 读取本机 `~/.ssh/config` 中的 `Host` 别名列表 |
| `GET /api/ports` | 获取全部端口映射规则（含已暂停规则） |
| `POST /api/ports` | 新增端口规则并持久化，按需热重载 SSH |
| `PUT / PATCH /api/ports/:local` | 修改规则或切换启用/暂停状态 |
| `DELETE /api/ports/:local` | 删除端口规则并按需热重载 SSH |
| `POST /api/probe` / `POST /api/probe/:local` | 立即触发全端口或指定端口探活 |
| `POST /restart` | 手动重启 SSH 隧道 |
| `POST /stop` | 停止守护进程并退出 |

---

## 4. 配置文件 `config.json`

可参考 [config.example.json](config.example.json) 创建 `config.json`（已加入 `.gitignore`，不会提交到仓库）：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `host` | `""` | 目标 SSH 主机（`~/.ssh/config` 别名或 `user@host`） |
| `bind` | `127.0.0.1` | 本地绑定地址；设为 `0.0.0.0` 可供局域网访问（注意安全风险） |
| `ports` | `[]` | 端口列表，支持数字 `8080` 或对象 `{"local":15432,"remote":5432,"host":"127.0.0.1","probeMode":"tcp","label":"PostgreSQL","enabled":true}` |
| `controlPort` | `47654` | Web 控制台与 API 监听端口 |
| `healthIntervalMs` | `10000` | 本地端口监听巡检间隔（毫秒） |
| `probeIntervalMs` | `30000` | 应用层探活间隔（毫秒） |
| `probeMode` | `http` | 默认探测模式：`http` 或 `tcp` |
| `maxConsecutiveProbeFailures` | `3` | 全端口连续传输层失败次数阈值（触发重连） |
| `partialRetryMs` | `120000` | 未归因缺失端口的兜底重试间隔 |
| `freePortRetryMs` | `5000` | 端口占用释放后的抢回间隔 |
| `startupTimeoutMs` | `45000` | 等待 SSH 端口绑定就绪超时 |
| `backoffMs` | `[2000,...,60000]` | 断线重连退避序列 |
| `sshOptions` | 见示例文件 | 透传给 `ssh -o` 的参数 |
| `logMaxBytes` | `5242880` | 单个日志文件大小上限（超限轮转为 `tunnel.log.1`） |

---

## 5. 开机 / 登录自启

### Windows（任务计划程序）

```bat
schtasks /Create /TN "SSH-Tunnel-Manager" /SC ONLOGON /RL LIMITED ^
  /TR "node.exe C:\path\to\ssh-tunnel-manager\tunnel.js run"
```

### macOS（LaunchAgent）

复制模板 `scripts/macos/com.ssh-tunnel.manager.plist.example` 到 `~/Library/LaunchAgents/com.ssh-tunnel.manager.plist`，替换其中的路径与 `node` 可执行文件位置后加载：

```bash
launchctl load -w ~/Library/LaunchAgents/com.ssh-tunnel.manager.plist
```

### Linux（systemd 用户服务）

复制模板 `scripts/linux/ssh-tunnel.service.example` 到 `~/.config/systemd/user/ssh-tunnel.service`，确认路径无误后启用：

```bash
systemctl --user daemon-reload
systemctl --user enable --now ssh-tunnel.service
```

---

## 6. 端口占用与常见问题

- **本地端口被其他程序占用**：
  - 守护进程不会因个别端口冲突而断开其他正常端口，会在状态面板中标明占用进程名称及 PID（Unix 下若端口被 root/其他用户进程占用且无权限读取 PID，会提示“被其他用户或系统进程占用”）。
  - 可直接在控制台点击该行的**编辑**，将本地端口改为其他未占用端口（异端口映射，例如 `18080 → 8080`）。
  - Windows 若低位端口频繁被临时动态端口抢占，可通过管理员命令行检查并恢复默认动态端口范围：`netsh int ipv4 show dynamicport tcp` / `netsh int ipv4 set dynamicport tcp start=49152 num=16384`。
- **非 HTTP 服务一直提示 `连接重置`**：
  - 将该端口的探测方式切换为 `TCP`（点击编辑或添加时选择 `TCP`）。
- **Windows 维护提醒**：
  - `scripts/windows/launch.vbs`、`scripts/windows/tunnel.cmd`、`scripts/windows/create-shortcut.ps1` 须保持纯 ASCII 编码。

---

## 7. 项目结构

```text
ssh-tunnel-manager/
├─ tunnel.js                     # 跨平台守护进程、CLI 与 HTTP 控制服务（零依赖）
├─ dashboard.html                # Web 控制台前端（亮/暗主题 + 连接配置 + 端口管理）
├─ config.example.json           # 配置模板
├─ package.json                  # npm 元数据与快捷脚本
├─ assets/
│  ├─ app-icon.ico               # Windows 桌面快捷方式图标
│  └─ icon-preview.png           # 图标尺寸预览
├─ scripts/
│  ├─ make-icon.js               # 图标生成脚本（自带 PNG/ICO 编码器）
│  ├─ windows/                   # Windows cmd / vbs 启动器与快捷方式脚本
│  ├─ macos/                     # macOS .command 启动器与 LaunchAgent 模板
│  └─ linux/                     # Linux POSIX 封装与 systemd user unit 模板
├─ test/
│  └─ tunnel.test.js             # Node 内置 test runner 单元与集成测试
└─ .github/workflows/ci.yml      # Windows / macOS / Linux 三平台 CI
```

## License

[MIT](LICENSE)
