# PixWit 术语表（人话版）

> 用途：把仓库和对话里出现的代号、缩写、界面名字翻成人话。**权威定义仍在各自文档**，本表只做速查；有冲突时以 [CONSTRAINTS.md](CONSTRAINTS.md) / [KNOWLEDGE_BASE.md](KNOWLEDGE_BASE.md) / [USER_GUIDE.md](USER_GUIDE.md) 为准。
> 遇到看不懂的词先查这里；新增术语请同步补一行（流程见 [CONSTRAINTS.md](CONSTRAINTS.md) 的「先 Issue 再 PR，合并要我批准」）。
> 最近更新于 2026-12-26。

## 1. 文档代号

| 代号 | 人话 | 权威文件 |
| --- | --- | --- |
| `KB-xx` | 研发知识库条目，编号对应一类**缺陷模式**（如 KB-17 = 浮层视口用硬编码常量导致工具条跑出屏幕） | [KNOWLEDGE_BASE.md](KNOWLEDGE_BASE.md) |
| `C-xx` | 工程约束编号（如 C-17 = Windows 坐标/DPI/窗口边界） | [CONSTRAINTS.md](CONSTRAINTS.md) |
| 「先 Issue 再 PR，合并要我批准」 | 原编号 `C-22`，2026-12-26 按用户要求改用可读名称，编号退役；旧 PR、评论里的 `C-22` 即指此条 | [CONSTRAINTS.md](CONSTRAINTS.md) |
| Issue #n | GitHub 上的缺陷/需求单，进度与验收记录都在那里 | [Issues](https://github.com/Raing5Days/PixWit/issues) |
| PR #n | 合并请求；代码改动一律走分支 + PR，不直接推默认分支 | [Pull requests](https://github.com/Raing5Days/PixWit/pulls) |

## 2. 流程与验证

| 词 | 意思 |
| --- | --- |
| 默认分支 | `perf/optimization`（不是 `main`） |
| `nsh check` | 类型检查，在 `app/` 下跑 |
| `nsh test` | 无头测试，在 `app/` 下跑（当前 180 项） |
| `nsh run` | 起**开发版**：本地开发宿主 + 热重载，仅用户明确要求实机检查时才用 |
| `nsh package --target windows` | 打发布产物；**只有用户说发版才做** |
| 无头验证 | 在沙盒里跑、不弹真实窗口；通过 ≠ 实机通过 |
| 实机验收 | 用户在真实桌面上手确认，结论写回 Issue |
| 开发版 | `nsh run` 起的调试实例（`app/.nsh/rust/target/debug` 下的宿主），不写 HKCU 文件关联 |
| 正式版 | `C:\Users\wty80\AppData\Local\Programs\PixWit\PixWit.exe`，由 release 构建 |
| squash 合并 | 把一个 PR 的多个提交压成一条提交进默认分支 |
| CI | 两个 job：`Docs and CI checks`（文档/脚本/空白检查）、`Windows headless checks`（`nsh check` + `nsh test` + Rust 测试） |

## 3. 界面与功能

| 词 | 意思 |
| --- | --- |
| 遮罩 / overlay | 按 `Alt+W` 后覆盖屏幕的选区窗口（`RegionSelectorOverlay`），选中区域后在其上做标注 |
| 冻结帧 | 按快捷键瞬间抓下的全屏静态画面（`freeze_screen`），物理像素 1:1 不降采样 |
| 选区 | 遮罩上拖出的矩形；日志里写作 `sel=x,y,w,h` |
| 主工具条 | 选区上方/下方的标注工具条；日志里写作 `bar=` |
| 二级样式条 | 选中某个标注工具（文字、折线、水印…）后弹出的颜色/粗细条；日志里写作 `sub=` |
| OCR 卡片 | 选区 OCR 结果的浮层卡片 |
| 尺寸药丸 / sizePill | 选区角落显示 `宽×高` 的小标签 |
| 长截图控制条 | 滚动采集（纵向/横向拼接）时的控制与状态浮条 |
| 悬浮胶囊 | 桌面上常驻的 48×92 小入口，偏好设置里可关（`showFloatingCapsule`） |
| 贴图 | 把截图变成 1:1 置顶无边框窗口（StickyNote），可拖动/缩放/去底/局部裁剪 |
| 录屏状态条 | 录屏时的悬浮胶囊（时间、暂停、实时标注、停止） |
| 查看器 / 画廊 | `ViewerWindow`（看图看视频）/ 历史画廊（SQLite 索引 + 缩略图） |

## 4. 坐标、显示与日志

| 词 | 意思 |
| --- | --- |
| points（逻辑像素） | NSH 里窗口位置、布局、`onLayout` 的坐标单位，随系统缩放变化 |
| 物理像素 | 真实像素；抓屏接口（`freeze_screen`）返回的是物理像素，换算必须显式做 |
| DPI 缩放 | 本机为 200%：2560×1600 物理 → 1280×800 points（任务栏占 48，可用高 752） |
| 显示器逻辑 bounds | 显示器在 points 下的矩形；本机 `0,0,1280x800` |
| 虚拟桌面原点 | 多屏时坐标可为负，所有跨屏换算以它为基准 |
| 视口 / viewport | 浮层真正可用的范围 = 实测根视图尺寸 ∩ 显示器逻辑 bounds（`resolveOverlayViewport`） |
| `overlay_bar_layout` | 诊断日志行：记录一次工具条布局的 `mon`（显示器）/ `view`（视口）/ `sel`（选区）/ `bar`（主条）/ `sub`（二级条） |
| `subMeasured` | 日志字段：`0` = 二级条还没量到真实宽度、用的是估算；`1` = 已用 `onLayout` 实测 |
| `viewer_launch.log` | 诊断日志，位于 `%LOCALAPPDATA%\PixWit\viewer_launch.log`，实机验收靠它核对落点 |
