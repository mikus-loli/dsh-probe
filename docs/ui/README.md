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
