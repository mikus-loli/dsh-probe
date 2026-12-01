# 安全模型：探针的 agent 平面与登录插件的公开路径

这份文档解释 `@xgone/dsh-remote`（登录插件）的本地补丁做了什么、为什么不会开洞，以及
真正的风险在哪里。

## 1. 两部分平面，两种凭据

| 平面 | 路径 | 谁在访问 | 凭据 |
| --- | --- | --- | --- |
| 浏览器平面 | `/api/dsh-probe/*` | 面板页面 | 登录插件的会话 cookie（`dsh_session`）+ 回环/连接信任围栏 |
| agent 平面 | `/auth/dsh-probe/rpc`、`/auth/dsh-probe/terminal` | 被监控主机上的 agent | 每台主机一条 48 字符随机令牌 |

agent 平面从来不是给浏览器用的：agent 通过 `Authorization: Bearer <token>` 携带令牌，
不在 URL 里带（URL 会进代理访问日志、崩溃报告）。服务端同时拒绝带 `Origin` 头的握手
—— 浏览器一定会发，Go 客户端不会发 —— 所以即使令牌泄漏，也无法在别人的浏览器标签里
被脚本利用。

## 2. 登录插件为什么要改

`@xgone/dsh-remote` 会把 `webServer.register` 和 `webServer.registerUpgrade` 全部包一层
cookie 校验。它对 HTTP 有一个例外（`/auth/*` 属于插件自己），但 WebSocket 那条包装里漏了
同样的判断，也没有提供「声明某个前缀由插件自己鉴权」的入口。结果是：agent 的 socket 永远
握手失败，终端也永远连不上。

补丁（`scripts/patch-dsh-remote.mjs`）做两件事：

1. **upgrade 网关复用 HTTP 网管的同一条公开路径判断** —— 和上游注释表达的意图一致：
   `/auth/*` 由插件自己负责鉴权。
2. **新增 `publicPaths` 配置**，HTTP 与 upgrade 两条网关都认。本机 profile 里登记了
   `/auth/dsh-probe`（`~/.dsh/profiles/web/cordis.patch.yml`）。

## 3. 这算不算开洞

不新增匿名能力。列进 `publicPaths` 的路径**仍然**要过探针自己的校验：

- `/auth/dsh-probe/rpc`：令牌必须匹配某台已启用主机，否则 401；只接受该主机的指标上报、
  读取该主机队列里的命令、上传该主机的执行结果。
- `/auth/dsh-probe/terminal`：令牌必须匹配主机，**且**会话必须属于这台主机，否则 403；
  会话 id 不是凭据。
- 页面侧的 `/api/dsh-probe/terminal` **没有**被放行，仍然要求登录 cookie，并且额外要求
  `Origin` 与 `Host` 同源（防跨站 WebSocket 劫持）。

也就是说：跳过的是「浏览器登录态」这一层，而这一层本来就不适用于 agent；探针自己的
令牌校验、主机归属校验、启用状态校验都还在。

## 4. 真正的风险（与补丁无关，但必须知道）

**主机令牌 ≈ 该主机的 root 权限。** agent 以 root 运行，能执行命令、开 PTY、读写文件。
拿到某台主机的令牌，就能在那台主机上做这些事情（也只能在那台主机上）。因此：

- 令牌文件是 `/etc/dsh-probe/agent.env`，`0600`，目录 `0700`；
- 令牌只保存在面板的 `hosts.json`（`0600`），泄漏面板备份等于泄漏所有主机的 root；
- 面板提供「轮换令牌」（`probe_manage` 的 `rotate_token`），怀疑泄漏时立刻轮换；
- 禁用主机后，新的 socket 握手会被拒绝（已有连接在下一次重连时失效）。

如果要更细的权限，需要的是**能力分级**（例如「只读监控」「允许命令但禁止 PTY」），这是
下一步可以做的，不是这次改动能解决的。

## 4b. 关掉它，以及谁在用（照抄 Komari）

- **关掉远程控制**：在 `/etc/dsh-probe/agent.env` 里加 `DSPROBE_DISABLE_REMOTE=1`
  并重启服务。命令通道、终端、文件操作全部拒绝（被拒的命令仍会回一个失败结果，
  面板不会干等 TTL），指标上报、延迟监测、自升级照常。这对应 Komari 的
  `--disable-web-ssh`。
- **登录横幅**：只要远程控制是开的，agent 会往 `/etc/motd` 写一段带起止标记的
  警告，写明「哪台面板、以哪个账号」能控制本机，以及关闭命令。进程正常退出时
  原样还原；`--once`（安装脚本的自检）不碰这个文件。
- **审计**：所有写操作（命令、终端开关、文件写/移动/改权限/改属主）写一行 JSON
  到 `$DSH_HOME/dsh-probe/audit.log`（0600，2 MiB 轮转一代）。命令行里的密码、
  令牌、bearer、私钥块在**写入前**已被替换为 `[REDACTED]`；读操作不记录。

## 5. 补丁会丢，怎么恢复

补丁改的是 `node_modules` 里的文件，升级 `@xgone/dsh-remote` 会覆盖它。恢复方式：

```sh
node scripts/patch-dsh-remote.mjs --check   # 看是否还带着补丁
node scripts/patch-dsh-remote.mjs           # 重新打，幂等
```

脚本只认四种锚点，遇到不认识的版本会**拒绝修改并退出 1**，不会打出一个半成品。补丁生效
需要重启 `dsh-web`。

如果补丁缺失且没有重新应用，agent 的 socket 会一直握手失败并自动退回 POST 上报——监控
不会中断，只有终端和实时命令下发会失效。
