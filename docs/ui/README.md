# 界面截图

每个页面两套：`pc-*` 是 1440×1100 的桌面视口，`ph-*` 是 390×844 的手机视口。全部由
无头 Chromium 通过 CDP 真实渲染后截图，不是设计稿。

| 文件 | 页面 |
| --- | --- |
| `*-01-wall` | 监控墙（卡片视图、亮色主题） |
| `*-02-detail` | 节点详情弹窗 |
| `*-03-wall-dark` | 监控墙（暗色主题） |
| `*-04-hosts` | 管理台 · 主机 |
| `*-05-remote` | 管理台 · 远程命令 |
| `*-06-terminal` | 管理台 · 终端 |
| `*-07-files` | 管理台 · 文件 |
| `*-08-latency` | 管理台 · 延迟监测 |
| `*-09-alerts` | 管理台 · 告警 |
| `*-10-audit` | 管理台 · 审计 |
| `*-11-settings` | 管理台 · 设置 |
| `ph-12-terminal-open` | 手机端：终端连上并在真 PTY 里执行命令 |
| `ph-13-wall-360` / `ph-14-files-360` | 360×780 的更窄视口，兜底检查 |
| `ph-15-settings-webhook` | 手机端设置页滚到 webhook 区块（卡片高度修复后的样子） |
| `pc-12-console-light` / `pc-13-console-dark` | 探针后台（管理台）跟随 DSH 主题的亮/暗两态 |
| `pc-14-wall-header-dark` | 暗色下监控墙顶栏右侧，主题切换按钮与太阳/月亮图标 |

## 这一轮截图发现并修掉的问题

1. **桌面端文件列表的操作粘连**：5 个行内操作直接相邻、且按钮带 `white-space: nowrap`，
   渲染成 `RenameModeOwnerDelete` 一串。改为 `inline-flex` + `gap` 分组。
2. **手机端文件列表被压扁**：5 列塞进 390px，文件名每行只剩一两个字符。641px 以下改为
   「一行一卡片」：`data-label` 提供字段名，文件名独占一行，操作换到单独一行。
3. **手机端审计列表右侧被切**：同一原因，套用同一套堆叠规则。
4. **设置页 webhook 卡片被撑成 597px**：`.check` 的 `flex: 1 1 190px` 是为横向排列写的，
   放进纵向容器后那 190px 变成了高度，两个复选框各占 190px。改为 `flex: 0 0 auto` 后
   卡片 597 → 259px（桌面）、复选框 190 → 21px。

## 复核结论

- 三档宽度的横向溢出都是 0（整页 `scrollWidth == clientWidth`）：1440 / 390 / 360。
- 手机端终端 320px 高、`xterm` 屏幕宽 321px，命令回显与提示符正常。
- 暗色主题下卡片、指标条、徽章对比度与亮色主题一致。

## 怎么重新生成

脚本在 `scripts/screenshots.py`（容器里已装好 chromium 与 python websockets）：

```sh
/lsiopy/bin/python3 scripts/screenshots.py 1440 1100 pc    # 桌面
/lsiopy/bin/python3 scripts/screenshots.py 390 844 ph      # 手机
```

它会登录、点进探针、逐个切换管理台分区并截图，最后打印一次横向溢出测量结果。

## 主题一致性（0.8.4）

这一轮修的是「探针不跟 DSH」的问题，三处根因各不相同：

1. **主题切换按钮看不见**（用户报「日常模式和黑夜模式切换按键不显示」）。实测按钮只有
   12×12、内部 `svg` 是 0×0。原因是主题的 `* { margin: 0; padding: 0 }` 被构建作用域化成
   `[data-dsh-probe-view] .probe-theme *`（0,2,0），压过主题自身的
   `.theme-toggle svg { width: 18px; height: 18px }`（0,1,1）。在 `panel.module.css` 里补了
   特异性更高的图标尺寸与按钮热区规则。
   此外按钮只渲染「当前主题那个」图标，而上游是**两个图标同时在 DOM**、由
   `[data-theme="dark"]` 显隐；两者叠加导致两种主题下都显示被隐藏的那个，于是彻底空白。
   改成按上游两个图标都渲染。
2. **探针后台（管理台）不跟 DSH 主题**。`.page` 的深色规则挂在
   `.page[data-probe-theme='dark']` 与 `[data-dsw-theme='dark']` 上：前者没有任何组件设置过，
   后者不是 DSH 真实属性（DSH 写的是 `body[data-ds-dark-theme]`）。改为
   `body[data-ds-dark-theme] .page`。
3. **探针自己维护一份主题状态**。`ProbePanel` 用 `localStorage['dsh-probe-theme']` 独立记忆，
   于是可能 DSH 是亮的、探针是暗的。改为新增 `theme-source.ts` 桥接 DSH 的 `ctx.theme`：
   面板读 `getTheme().active.colorScheme`，切换按钮调 `setTheme()`，两边永远一致。

顺带修掉一个隐藏很久的构建缺陷：这套简易 CSS module 插件只改写 `.类名`，不认识
`:global(...)`，会把它原样写进产物（浏览器视为无效）。原来的 `:global([data-dsw-theme='dark'])`
因此**从未生效**——这也解释了为什么以前后台怎么都暗不下来。现在属性选择器直接写，不加
`:global()`。

截图：`pc-12` / `pc-13` 是同一个管理台在两种主题下的实测结果（背景 `#f8f6f9` ↔ `#0f0a15`，
文字同步翻转）；`pc-14` 是暗色顶栏右侧那个开关的放大图，`svg` 实测 18×18、按钮 30×30。
