<p align="center"><strong>简体中文</strong> | <a href="README_en.md">English</a></p>

<div align="center">
<h1><img src="https://raw.githubusercontent.com/OMSociety/dsh-ssh-tunnel/main/docs/logo.png" width="192" alt="DSH SSH Tunnel"><br>DSH SSH Tunnel</h1>

  <p>DeepSeek Harness 的多机 SSH 工作台：主机库、工作区授权、交互终端与双栏 SFTP。</p>
  <p>模型用 <strong>SSHManager</strong> 工具执行命令、传文件；你在侧栏管主机与授权。<strong>密钥不进模型上下文</strong>。</p>

  <p>
    <a href="https://www.npmjs.com/package/dsh-ssh-tunnel"><img src="https://img.shields.io/npm/v/dsh-ssh-tunnel?label=version&color=4f6ef7" alt="Version"></a>
    <img src="https://img.shields.io/badge/DSH-DeepSeek%20Harness-4D6BFE" alt="DSH">
    <a href="LICENSE"><img src="https://img.shields.io/github/license/OMSociety/dsh-ssh-tunnel?color=4f6ef7" alt="License"></a>
    <a href="https://github.com/OMSociety/dsh-ssh-tunnel/stargazers"><img src="https://img.shields.io/github/stars/OMSociety/dsh-ssh-tunnel?color=4f6ef7" alt="Stars"></a>
    <a href="https://github.com/OMSociety/dsh-ssh-tunnel/issues"><img src="https://img.shields.io/github/issues/OMSociety/dsh-ssh-tunnel?color=4f6ef7" alt="Issues"></a>
  </p>

<a href="#这是什么">这是什么</a> • <a href="#效果">效果</a> • <a href="#安装方式">安装方式</a> • <a href="#侧栏">侧栏</a> • <a href="#模型工具">模型工具</a> • <a href="#安全">安全</a> • <a href="#开发">开发</a> • <a href="#许可证与作者">许可证与作者</a>
</div>

## 这是什么

**DSH SSH Tunnel** 是 DeepSeek Harness 的社区插件。在右侧栏管理主机库，按工作区授权主机，然后打开**交互式终端**（xterm）或**双栏 SFTP**。

它**不会**把全局 `fs` / `subprocess` 换成一个远程盘：远端操作只发生在你显式调用的 `SSHManager` 工具与面板里，本地文件与远端文件始终是两侧分明的东西。

## 参考来源

**产品形态与部分 UX 参考开源项目 [LiveAgent](https://github.com/thirsty5034/LiveAgent)**（多机 SSH 主机库、授权管理、侧栏隧道管理、中央终端 / SFTP 等）。

## 效果

<table>
<tr>
<td width="66%" align="center"><img src="https://raw.githubusercontent.com/OMSociety/dsh-ssh-tunnel/main/docs/panel-sftp.png" alt="双栏 SFTP：左侧为本地工作区，右侧为远端目录" width="560"></td>
<td width="34%" align="center"><img src="https://raw.githubusercontent.com/OMSociety/dsh-ssh-tunnel/main/docs/panel-sidebar.png" alt="右侧栏：隧道会话页，连接、终端、SFTP 与断开" width="250"></td>
</tr>
<tr>
<td align="center">双栏 SFTP：在本地工作区与远端之间拖拽传输文件</td>
<td align="center">右侧栏：隧道会话页，连接主机并在中央打开终端或 SFTP</td>
</tr>
</table>

## 安装方式

本仓库以 DSH `0.3.0-rc.1` 为基线。安装前请在 [CHANGELOG](CHANGELOG.md) 中核对目标版本支持的宿主和功能。以下是指定版本的安装示例，请将 `<profile>` 换成目标配置名称：

```powershell
# 先停掉正在运行的 DSH（运行中的服务会锁住依赖，装完再起）
dsh plugin --profile <profile> add "dsh-ssh-tunnel@1.3.0"
```

> **提示**：装好后**刷新一下浏览器页面**，「SSH 隧道」入口才会出现在右侧栏——只重启宿主不够，客户端产物是页面加载时取的。

**首次使用（owner 浏览器会话）**

1. 在右侧栏「+」中打开「SSH 隧道」，到 **主机库** 添加一台主机（密码或私钥）
2. 切到 **工作区授权**，勾选本工作区可用的主机并保存
3. 回 **隧道会话** 点「连接」；首次连接会提示确认主机密钥指纹
4. 点 **终端** 得到一个交互式 shell，或点 **SFTP** 打开双栏面板
5. 让模型用 `SSHManager action=exec` 跑条命令、用 `sftp_list` 看目录、`sftp_upload` / `sftp_download` 传文件，验证整条链路

### 故障排查：旧版安装中断

若 CLI 报 `ERR_PNPM_IGNORED_BUILDS`，先核对报错中的包名。内置 SSH 客户端的版本无需为本插件编译原生扩展或批准 `ssh2`、`cpu-features` 的构建脚本。其他包的审批请单独处理，不要放宽整个 profile 的构建策略。

安装中断后，若目标 profile 的 `package.json` 中 `dependencies` 已有 `dsh-ssh-tunnel`，但 `dsh.profile.bundles` 中没有，重复 `add` 不一定能补上登记。先排除主动禁用，并确认有兼容且内置 SSH 客户端的版本可安装。然后停止 DSH，运行 `dsh plugin --profile <profile> remove dsh-ssh-tunnel`，再用 `add` 安装该版本。

## 侧栏

侧栏只有一个 Tab，内部三页；界面随 DSH 界面语言在中文 / 英文间即时切换：

| 页面 | 作用 |
|---|---|
| **工作区授权** | 选择本工作区可用的主机，授权以 DSH 会话的原始工作区路径（`projectPathKey`）为准 |
| **主机库** | 主机增删改、OpenSSH 配置扫描导入；密码 / 私钥（含口令），密钥只存宿主侧 |
| **隧道会话** | 连接 / 断开，打开终端或 SFTP；掉线会话留墓碑，可重连（同一 id）或关闭；意外断开自动重连最多 3 次，ssh2 keepalive 30s × 3 |

扫描仅解析 `~/.ssh/config`，`IdentityFile` 只作为路径提示，扫描时不读取密钥文件。主机名（忽略大小写）、端口和用户名都相同的条目只列一次，主机库里已有的会跳过。侧栏启动时若会话尚未就绪，会自动重试有限次数；仍未就绪时可点「刷新」。

### 设置远端默认工作目录

在 SFTP 右栏打开目录，点「将当前目录设为默认」，也可以右键文件夹选「设为工作区默认目录」。点击底部的路径可返回默认目录。浏览其他目录不会改动设置。同一台主机在不同工作区中可以有不同的默认目录。撤销授权或删除主机会清除相应设置。

- SFTP 右栏打开时进入默认目录，未设置时从 `/` 开始。目录失效时可输入其他绝对路径、打开根目录或清除默认值。
- Linux 等主机使用 `/srv/site` 这样的绝对路径。Windows 主机使用带盘符的绝对路径，例如 `D:/Projects` 或 `D:\Projects`，保存后统一显示为 `D:/Projects`。切换到其他盘时可以直接输入 `E:/`。`D:` 和 `D:Projects` 不是绝对路径。
- 新终端先进入默认目录，已有终端保留当前位置。`/` 开头的目录使用 POSIX shell 语法。使用盘符目录时，插件先识别远端的 `cmd.exe` 或 PowerShell。`cmd.exe` 可能展开路径中的 `%` 和 `!`，因此含这两种字符的目录只能通过 SFTP 浏览或改用 PowerShell。无法识别解释器或进入目录时，不执行后续命令，新终端也不接收输入。远端 shell 的启动脚本仍可能改变目录。
- 模型的相对 SFTP 路径以默认目录为起点，绝对路径优先。例如，保存 `/srv/site` 后，用 `sftp_list` 查看 `assets` 会列出 `/srv/site/assets`。清除默认值后，命令、终端和模型的相对 SFTP 路径使用服务器各自的起始目录。

## 模型工具

切换 DSH 执行主机（Execution Host）不会切换 `SSHManager` 的目标。远端操作仍用 `host_id` 或 `session_id` 指定目标，按本地工作区核验授权。上传和下载的 `local_path` 指 DSH 宿主上的本地路径，不是所选执行主机上的路径。

`SSHManager` 的动作按用途分组：

| 动作 | 作用 |
|---|---|
| `list_hosts` / `list_sessions` | 列出已授权主机及其已设置的 `remote_dir`，或列出会话 |
| `create_session` / `close_session` | 建立或关闭会话（配合 `session_strategy`） |
| `exec` | 在默认目录执行 `command`，可用绝对路径 `cwd` 单次覆盖，用 `timeout_ms` 指定超时 |
| `sftp_list` / `sftp_stat` / `sftp_read_text` / `sftp_write_text` | 远端目录、元数据与文本读写 |
| `sftp_mkdir` / `sftp_rename` / `sftp_delete` | 远端建目录、重命名、删除 |
| `sftp_upload` / `sftp_download` | 在本地工作区与远端之间传文件 |
| `read_session` / `send_input` / `resize_session` | 交互式会话的读取、输入与窗口尺寸 |

- 会话策略：`reuse_or_create`（默认，会复活同主机已断开的会话）、`new`、`require_existing`，或显式传 `session_id`
- 超时：默认 exec 30s、SFTP 元数据 30s、SFTP 传输 120s、shell 类操作（`read_session` / `send_input` / `resize_session`）10s；`timeout_ms` 可覆盖，取值钳制在 1000–300000，整次调用另有 300s 上限
- `max_bytes` 按原始字节计，范围为 1024–1048576。exec 默认 256 KiB，stdout 和 stderr 按收到数据的顺序共用这份预算；`sftp_read_text` 默认 512 KiB，保留文件开头的字节。超过预算时，工具文本中有 `truncated: true`。
- `SSHManager` 成功时返回 `text` 和 `isError: false`；失败时由 DSH 标记调用失败，诊断信息在错误正文中，不返回成功值。
- `exec` 只有明确的退出码 0 才算成功。命令返回的文本包含 stdout、stderr 和退出状态，如 `exit: 0` 或 `exit: killed by signal TERM (no exit-status)`；连接中断且没有退出状态时显示 `exit: unknown` 并提示输出可能不完整。
- `send_input` 原样发送回车、空格和多行文本。侧栏用 `shellRead` 分页读取终端输出：最多保留 512 KiB，每页最多 256 KiB。传回上页的 `since` 读下一页；`dropped: true` 表示所需记录已被淘汰，应从 `baseSeq - 1` 重读。
- 认证方式只有**密码**或**私钥**；键盘交互式认证（含堡垒机网页 MFA）不支持

## 安全

**谁可以管理**：侧栏接口、健康检查和终端静态资源仅对宿主确认的所有者（`owner`）开放。所有者管理主机库与信任库，侧栏操作按请求指定的工作区处理。`SSHManager` 从宿主会话取得工作区，不能通过工具参数切换授权范围。

**「工作区内修改」的范围**。DSH 的文件策略约束本机写入。远端默认目录只决定起点，SSH 账号可以访问哪些文件由服务器决定。设置默认目录不会切换 DSH 工作区，也不会限制 `..`、绝对路径或命令的访问范围。

| 模型操作 | 只读 | 工作区内修改 | 完全访问 |
|---|---|---|---|
| 浏览、读取远端文件 | 无额外审批 | 无额外审批 | 无额外审批 |
| `exec`（含查询命令）、`send_input`、远端写文件、建目录、改名、删除、上传 | 每次批准 | 每次批准 | 无额外审批 |
| 下载到本机 | 拒绝 | 在插件传输范围内，且位于会话当前工作目录或额外可写目录内 | 仍受插件传输范围限制 |

单次批准只对本次调用有效。拒绝、取消或无法审批时，操作停止。模型下载在创建临时文件前和替换目标前都要通过本机写入检查。你在侧栏手动操作时使用所有者权限，仍须遵守工作区授权和传输路径限制。

- **连接必须先授权**：只能连接已在「工作区授权」中勾选并保存的主机。连接不会自动授权。
- **撤权与取消**：交付前复核授权；下载先写入同目录临时文件，成功并通过复核后才替换目标。下载失败、取消或复核未通过时保留原文件。取消上传不能撤回远端已经写入的字节；重试前请检查远端文件。
- **本地路径限制**：上传、下载、列举、建目录、删除和重命名的本机路径须位于本地工作区或 `DSH_SSH_TUNNEL_WORKSPACE_ROOT` 显式指定的目录内。插件检查路径本身和解析符号链接后的实际路径，越界或无法确定根目录时拒绝操作。
- 工具结果与列表 API 不返回 password / PEM / 口令
- 主机密钥以 **SHA256 hex** 存入 `known_hosts.json`；首次连接或指纹变更时在侧栏确认（展示指纹）
- 优先使用密钥登录；若 `secrets.json` 可能泄露请立即轮换凭据
- 认证方式为密码或私钥

## 数据放在哪

`$DSH_HOME/ssh-tunnel/`（目录权限 `0700`；此为 POSIX 系统行为——Windows 的 NTFS 权限由继承 ACL 决定，`chmod` 不改 DACL）：

| 文件 | 内容 | 权限（POSIX） |
|---|---|---|
| `hosts.json` | 主机元数据（不含密钥明文） | `0600` |
| `secrets.json` | 密码 / PEM / 口令 | `0600` |
| `grants.json` | 各工作区的授权主机 `hostIds` 与按主机保存的默认目录 `remoteDirs` | `0600` |
| `known_hosts.json` | 已信任的主机密钥指纹 | `0600` |

## 开发

在源码仓库根目录按 CI 的方式运行 `npm install --ignore-scripts` 安装开发依赖。npm 安装包不包含开发脚本。

```sh
npm test                            # 终端和命令目录测试（需 sh）及完整自检
npm run check                       # 语法检查 + check:ssh + 自检
npm run check:ssh                   # 核对 SSH 客户端和第三方许可声明能否复现
node scripts/smoke-test.mjs --no-listen  # 跳过需要回环监听的用例
npm run test:pack                   # 核对 npm 实际打包成员，并验证故意缺件会失败
npm run build:preview               # 重出 docs/ 下的预览图（需本机 Chrome，CHROME_PATH 可指定）
node scripts/portal-probe.mjs       # 客户端 Tab 渲染探针（能解析到 react 时生效，否则明确跳过）
```

完整自检使用临时数据目录和监听 `127.0.0.1` 的 ssh2 测试服务，不依赖公网、远程主机或运行中的 DSH。Windows 本机还会用 `cmd.exe`、Windows PowerShell 和 PowerShell 7（`pwsh.exe`）验证盘符目录。CI 在 Ubuntu 上执行语法检查、完整自检和打包核查，在 Windows 和 macOS 上只运行终端目录专项。

`ssh2` 作为开发依赖安装，但其客户端及内联依赖随插件分发。修改打包脚本或更新相关依赖（含 Dependabot PR）时，合并前须运行 `npm run build:ssh`，复核第三方许可，随 PR 提交 `lib/vendor/ssh2-client.cjs` 和 `THIRD_PARTY_NOTICES.txt` 的变更。

仓库结构：

```text
lib/index.js            宿主入口：工具注册、/dsh-ssh-tunnel/api 路由、授权与路径守卫、xterm 资产下发
lib/client.js           客户端 bundle（已入库；dsh plugin add 不做构建）
lib/session.js          会话生命周期：连接、keepalive、掉线墓碑与自动重连、exec/SFTP 执行
lib/shared/             宿主与客户端共用纯函数：path / args / host-key / host-summary / http-trust / persist /
                        remote-dir / session-auth / session-policy / shell-buffer / vendor
docs/preview/           预览输入：fixture.json 为虚构数据，panel.html 与 docs/panel-*.png 由 build:preview 生成
scripts/                remote-shell-test.mjs · smoke-test.mjs · check-pack.mjs · portal-probe.mjs · build-preview.mjs · build-ssh.mjs
cordis.patch.yml        包内 bundle patch，CLI 据此写入 dsh.profile.bundles
```

### xterm 加载

`@xterm/xterm@5.5.0` 与 `@xterm/addon-fit@0.11.0` 是钉死的运行时依赖。宿主把它们的 UMD 与 CSS 从同源白名单路由下发（`/dsh-ssh-tunnel/vendor/xterm.js|addon-fit.js|xterm.css`），客户端用普通 `<script>` / `<link>` 加载。没有 CDN 回退，也不依赖模块表。

## 支持与致谢

- 如果这个插件对你有帮助，欢迎点亮 Star；有问题或建议请提 [Issue](https://github.com/OMSociety/dsh-ssh-tunnel/issues) 或 [Pull Request](https://github.com/OMSociety/dsh-ssh-tunnel/pulls)。
- 变更记录见 [CHANGELOG](CHANGELOG.md)。
- LiveAgent（[thirsty5034/LiveAgent](https://github.com/thirsty5034/LiveAgent)）：产品形态与部分 UX 的参考来源（见上文「参考来源」）
- DeepSeek Harness：插件、工具与 agent shell 的宿主

## 许可证与作者

[MIT](LICENSE)。授权条款与版权归属以 LICENSE 为准；上游项目与代码作者 [@thirsty5034](https://github.com/thirsty5034)。
