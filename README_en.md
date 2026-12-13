<p align="center"><a href="README.md">简体中文</a> | <strong>English</strong></p>

<div align="center">
<h1><img src="https://raw.githubusercontent.com/OMSociety/dsh-ssh-tunnel/main/docs/logo.png" width="192" alt="DSH SSH Tunnel"><br>DSH SSH Tunnel</h1>

  <p>A multi-host SSH workbench for DeepSeek Harness: host inventory, workspace access, interactive terminals and dual-pane SFTP.</p>
  <p>The model drives the <strong>SSHManager</strong> tool to run commands and move files; you manage hosts and grants in the sidebar. <strong>Secrets never enter model context</strong>.</p>

  <p>
    <a href="https://www.npmjs.com/package/dsh-ssh-tunnel"><img src="https://img.shields.io/npm/v/dsh-ssh-tunnel?label=version&color=4f6ef7" alt="Version"></a>
    <img src="https://img.shields.io/badge/DSH-DeepSeek%20Harness-4D6BFE" alt="DSH">
    <a href="LICENSE"><img src="https://img.shields.io/github/license/OMSociety/dsh-ssh-tunnel?color=4f6ef7" alt="License"></a>
    <a href="https://github.com/OMSociety/dsh-ssh-tunnel/stargazers"><img src="https://img.shields.io/github/stars/OMSociety/dsh-ssh-tunnel?color=4f6ef7" alt="Stars"></a>
    <a href="https://github.com/OMSociety/dsh-ssh-tunnel/issues"><img src="https://img.shields.io/github/issues/OMSociety/dsh-ssh-tunnel?color=4f6ef7" alt="Issues"></a>
  </p>
<a href="#what-this-is">What this is</a> • <a href="#screenshots">Screenshots</a> • <a href="#installation">Installation</a> • <a href="#sidebar">Sidebar</a> • <a href="#model-tool">Model tool</a> • <a href="#security">Security</a> • <a href="#development">Development</a> • <a href="#license-and-author">License and author</a>
</div>

## What this is

**DSH SSH Tunnel** is a community plugin for DeepSeek Harness. Use the right sidebar to manage hosts, grant access per workspace and open an **interactive terminal** (xterm) or **dual-pane SFTP**.

It does **not** replace the global `fs` / `subprocess` with a remote disk: remote operations happen only in the `SSHManager` tool you call explicitly and inside the panel, and local and remote files remain two clearly separated sides.

## Prior art

**The product shape and several UX patterns are informed by the open-source [LiveAgent](https://github.com/thirsty5034/LiveAgent)** (multi-host SSH inventory, access management, sidebar tunnel management, center terminal / SFTP surfaces).

## Screenshots

<table>
<tr>
<td width="66%" align="center"><img src="https://raw.githubusercontent.com/OMSociety/dsh-ssh-tunnel/main/docs/panel-sftp.png" alt="Dual-pane SFTP with the local workspace on the left and the remote directory on the right" width="560"></td>
<td width="34%" align="center"><img src="https://raw.githubusercontent.com/OMSociety/dsh-ssh-tunnel/main/docs/panel-sidebar.png" alt="Sidebar: the Sessions page with connect, terminal, SFTP and disconnect" width="250"></td>
</tr>
<tr>
<td align="center">Dual-pane SFTP: drag files between the local workspace and a remote directory</td>
<td align="center">Sidebar: the Sessions page — connect a host, then open the terminal or SFTP in the center</td>
</tr>
</table>

## Installation

This repository targets DSH `0.3.0-rc.1`. Check the [CHANGELOG](CHANGELOG.md) for the host versions and features supported by your chosen release. To install a specific version, replace `<profile>` with your profile name in this example:

```powershell
# stop the running DSH first (a live service holds the dependency lock; start it again afterwards)
dsh plugin --profile <profile> add "dsh-ssh-tunnel@1.3.0"
```

> **Note**: After installing, **refresh the browser page** for the "SSH Tunnel" entry to appear in the sidebar — restarting the host alone is not enough, because the client artifact is fetched when the page loads.

**First run (owner browser session)**

1. Select **SSH Tunnel** from the sidebar **+** menu and add a host on the **Hosts** page (password or private key)
2. In **Workspace access**, select the hosts this workspace can use and save
3. Back on **Sessions**, press Connect; the first connection asks you to confirm the host key fingerprint
4. Click **Terminal** for an interactive shell, or **SFTP** for the dual-pane panel
5. Have the model run `SSHManager action=exec`, list a directory with `sftp_list`, and move a file with `sftp_upload` / `sftp_download` to verify the whole chain

### Troubleshooting: interrupted installation of an older release

If the CLI reports `ERR_PNPM_IGNORED_BUILDS`, check which packages it names. Releases that bundle the SSH client require neither native addon compilation nor build script approval for `ssh2` or `cpu-features` to install this plugin. Review other packages separately without relaxing the entire profile's build policy.

After an interrupted install, the target profile's `package.json` may list `dsh-ssh-tunnel` in `dependencies` but not in `dsh.profile.bundles`. Repeating `add` alone may not restore registration. First rule out intentional disabling and confirm that a compatible release with the bundled SSH client is available. Then stop DSH, run `dsh plugin --profile <profile> remove dsh-ssh-tunnel` and use `add` to install that release.

## Sidebar

One sidebar tab with three pages; the UI follows the DSH interface language between Chinese and English live:

| Page | Purpose |
|---|---|
| **Workspace access** | Choose which hosts this workspace can use. Grants are keyed by the DSH session's original workspace path (`projectPathKey`) |
| **Hosts** | Host CRUD and OpenSSH config scan import; password or private key (with passphrase), keys stay host-side |
| **Sessions** | Connect / disconnect, open the terminal or SFTP; dropped sessions stay as tombstones you can reconnect (same id) or close; unexpected drops auto-reconnect up to 3 times, ssh2 keepalive 30s × 3 |

OpenSSH scans parse only `~/.ssh/config`. The scan treats `IdentityFile` as a path hint without reading the key file. It shows each combination of hostname (case-insensitive), port and username only once and skips hosts already saved. If the session is not ready at startup, the sidebar retries a limited number of times. Click **Refresh** to retry manually.

### Set a default remote working directory

Open a folder in the right SFTP pane and click **Use current folder**, or right-click a folder and choose **Set as workspace default**. Click the saved path to return to it. Browsing leaves the default unchanged. Each workspace can have its own default on the same host. Revoking the grant or deleting the host clears the corresponding setting.

- The SFTP pane opens at the saved directory, or `/` if none is set. If the directory is unavailable, enter another absolute path, open the root or clear the default.
- Use an absolute path such as `/srv/site` on Linux. On Windows, enter a drive path such as `D:/Projects` or `D:\Projects`. Both are saved as `D:/Projects`. Enter `E:/` to switch drives. Neither `D:` nor `D:Projects` is absolute.
- New terminals start in the saved directory. Existing shells keep their location. Paths starting with `/` use POSIX shell syntax. For drive paths, the plugin first identifies the remote shell as `cmd.exe` or PowerShell. Because `cmd.exe` may expand `%` and `!`, use SFTP or PowerShell for directories containing those characters. If identification or the directory change fails, the command does not run and a new terminal accepts no input. Remote shell startup scripts may still change directories.
- Relative model SFTP paths start at the saved directory. Absolute paths take precedence. With `/srv/site` saved, `sftp_list` on `assets` lists `/srv/site/assets`. Clearing the default restores the server's starting directories for commands, terminals and relative model SFTP paths.

## Model tool

Switching the DSH Execution Host does not retarget `SSHManager`. Remote operations still use `host_id` or `session_id`, and grants are checked against the local workspace. For uploads and downloads, `local_path` refers to a path on the machine running DSH, not on the selected execution host.

`SSHManager` actions, grouped by purpose:

| Action | Purpose |
|---|---|
| `list_hosts` / `list_sessions` | List granted hosts with `remote_dir` when set, or list sessions |
| `create_session` / `close_session` | Open or close a session (together with `session_strategy`) |
| `exec` | Run `command` in the default directory, with an optional absolute `cwd` for one call and `timeout_ms` for the timeout |
| `sftp_list` / `sftp_stat` / `sftp_read_text` / `sftp_write_text` | Remote listing, metadata and text I/O |
| `sftp_mkdir` / `sftp_rename` / `sftp_delete` | Remote directory creation, rename and delete |
| `sftp_upload` / `sftp_download` | Transfer files between the local workspace and the remote side |
| `read_session` / `send_input` / `resize_session` | Read, feed and resize an interactive session |

- Session strategies: `reuse_or_create` (default; revives a disconnected session for that host), `new`, `require_existing`, or an explicit `session_id`
- Timeouts: exec 30s, SFTP metadata 30s, SFTP transfers 120s, shell operations (`read_session` / `send_input` / `resize_session`) 10s by default; `timeout_ms` overrides them, clamped to 1000–300000, with a 300s ceiling for the whole call
- `max_bytes` counts raw bytes, from 1024 to 1048576. For exec, stdout and stderr share a single budget in arrival order (default 256 KiB). `sftp_read_text` retains the file prefix (default 512 KiB). When data exceeds the budget, the tool text includes `truncated: true`.
- On success, `SSHManager` returns `text` and `isError: false`. On failure, DSH marks the call as failed and reports diagnostics in the error text instead of returning a success value.
- `exec` succeeds only with a known zero exit code. The command report includes stdout, stderr and an exit line such as `exit: 0` or `exit: killed by signal TERM (no exit-status)`. If the connection drops before an exit status arrives, it reports `exit: unknown` and warns that output may be partial.
- `send_input` sends carriage returns, whitespace and multiline text verbatim. The sidebar pages through terminal output with `shellRead`: up to 512 KiB retained, at most 256 KiB per page. Pass the previous page’s `since` to continue; `dropped: true` means the requested records were evicted, so resume from `baseSeq - 1`.
- Authentication is **password** or **private key** only; keyboard-interactive (including bastion web MFA) is not supported

## Security

**Who can manage hosts**: sidebar routes, the health check and static terminal assets require a host-verified `owner`. The owner manages the host and trust stores; sidebar operations use the workspace specified in the request. `SSHManager` gets its workspace from the host session; a tool argument cannot select a different grant scope.

**Scope of workspace-write**. The DSH file policy governs local writes. The remote default selects a starting directory. The server determines what the SSH account can access. Saving a directory leaves the DSH workspace unchanged and places no restrictions on `..`, absolute paths or commands.

| Model operation | Read-only | Workspace-write | Full access |
|---|---|---|---|
| Browse and read remote files | No extra approval | No extra approval | No extra approval |
| `exec` (including queries), `send_input`, remote writes, mkdir, rename, delete and upload | Approve each call | Approve each call | No extra approval |
| Download to the local machine | Denied | Within the plugin transfer roots and either the session's current workspace or an additional writable root | Within the plugin transfer roots |

Each approval covers one call. Rejection, cancellation or an unavailable approval channel stops the action. Model downloads check local write access before staging and again before replacing the destination. Manual sidebar actions use owner permissions and remain subject to workspace grants and transfer path checks.

- **Grant before connect**: only hosts selected and saved under **Workspace access** can be connected. Connecting never grants access automatically.
- **Revocation and cancellation**: the grant is checked again before delivery. Downloads go to a temporary file in the destination directory; only a successful, authorized download replaces the destination. Failure, cancellation or a failed grant check leaves the existing file intact. Cancelling an upload cannot undo bytes already written remotely; inspect the remote file before retrying.
- **Local path limits**: local paths for uploads, downloads, listings, directory creation, deletion and renaming must stay within the local workspace or the directory set by `DSH_SSH_TUNNEL_WORKSPACE_ROOT`. The plugin checks both the path and its real location after resolving symlinks. It rejects out-of-bounds paths and operations with no known root.
- Tool results and list APIs never return password / PEM / passphrase
- Host keys are stored as **SHA256 hex** in `known_hosts.json`; the first connect or a fingerprint change is confirmed in the sidebar with the fingerprint shown
- Prefer key-based auth; rotate credentials immediately if `secrets.json` may have leaked
- Authentication is password or private key

## Where data lives

Under `$DSH_HOME/ssh-tunnel/` (directory mode `0700`; this is POSIX behavior — on Windows NTFS permissions come from inherited ACLs and `chmod` does not change the DACL):

| File | Contents | Mode (POSIX) |
|---|---|---|
| `hosts.json` | Host metadata (no secret material) | `0600` |
| `secrets.json` | Passwords / PEM / passphrases | `0600` |
| `grants.json` | Each workspace's granted `hostIds` and per-host default directories in `remoteDirs` | `0600` |
| `known_hosts.json` | Trusted host key fingerprints | `0600` |

## Development

From the root of the source checkout, install development dependencies with `npm install --ignore-scripts`, as CI does. The npm package excludes development scripts.

```sh
npm test                            # shell and command directory tests (require sh) and full smoke suite
npm run check                       # syntax checks + check:ssh + smoke tests
npm run check:ssh                   # verify the SSH client and third-party notices are reproducible
node scripts/smoke-test.mjs --no-listen  # skip cases that require a loopback listener
npm run test:pack                   # verify npm pack members and missing-member regressions
npm run build:preview               # regenerate the preview images under docs/ (needs local Chrome; CHROME_PATH overrides)
node scripts/portal-probe.mjs       # client tab render probe (runs when react resolves, otherwise skips)
```

The full suite uses a temporary data directory and an ssh2 test server listening on `127.0.0.1`. It needs no public network, remote host or running DSH. On Windows it also tests drive paths with `cmd.exe`, Windows PowerShell and PowerShell 7 (`pwsh.exe`). CI runs syntax checks, the full suite and package verification on Ubuntu, and only the shell working-directory tests on Windows and macOS.

Although `ssh2` is installed as a development dependency, its client and bundled dependencies ship with the plugin. Before merging a build script change or related dependency update (including a Dependabot PR), run `npm run build:ssh`, review third-party licenses and include any changes to `lib/vendor/ssh2-client.cjs` and `THIRD_PARTY_NOTICES.txt` in the PR.

Layout:

```text
lib/index.js            Host entry: tool registration, /dsh-ssh-tunnel/api routes, grants and path guard, xterm asset serving
lib/client.js           Client bundle (committed; dsh plugin add does not build)
lib/session.js          Session lifecycle: connect, keepalive, drop tombstones and auto-reconnect, exec/SFTP execution
lib/shared/             Pure functions shared by host and client: path / args / host-key / host-summary / http-trust / persist /
                        remote-dir / session-auth / session-policy / shell-buffer / vendor
docs/preview/           Preview input: fixture.json is fictional data; panel.html and docs/panel-*.png are generated by build:preview
scripts/                remote-shell-test.mjs · smoke-test.mjs · check-pack.mjs · portal-probe.mjs · build-preview.mjs · build-ssh.mjs
cordis.patch.yml        In-package bundle patch the CLI turns into dsh.profile.bundles
```

### xterm loading

`@xterm/xterm@5.5.0` and `@xterm/addon-fit@0.11.0` are pinned runtime dependencies. The host serves their UMD and CSS from an allowlisted same-origin route (`/dsh-ssh-tunnel/vendor/xterm.js|addon-fit.js|xterm.css`), and the client loads them with plain `<script>` / `<link>` tags. There is no CDN fallback and no module-table requirement.

## Support and credits

- If this plugin helps you, a Star is welcome; questions and suggestions go to [Issues](https://github.com/OMSociety/dsh-ssh-tunnel/issues) or [Pull Requests](https://github.com/OMSociety/dsh-ssh-tunnel/pulls).
- Changes are recorded in the [CHANGELOG](CHANGELOG.md).
- LiveAgent ([thirsty5034/LiveAgent](https://github.com/thirsty5034/LiveAgent)): prior art for the product shape and several UX patterns (see "Prior art" above)
- DeepSeek Harness: the host for plugins, tools and agent shells

## License and author

[MIT](LICENSE). The license terms and copyright are defined by LICENSE; upstream project and code author [@thirsty5034](https://github.com/thirsty5034).
