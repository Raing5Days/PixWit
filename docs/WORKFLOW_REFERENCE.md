# PixWit 工程速查（代号 · 流程 · 坐标与日志）

> 领域词本身见根目录 [GLOSSARY.md](../GLOSSARY.md)；本文件只收仓库里出现的编号、命令、路径、日志字段与代码标识符。
> 权威定义仍在各自文档；本表只做速查，冲突时以 [CONSTRAINTS.md](CONSTRAINTS.md) / [KNOWLEDGE_BASE.md](KNOWLEDGE_BASE.md) / [USER_GUIDE.md](USER_GUIDE.md) 为准。
> 最近更新于 2026-12-26。

## 1. 文档代号

| 代号 | 人话 | 权威文件 |
| --- | --- | --- |
| `KB-xx` | 研发知识库条目，编号对应一类缺陷模式（如 KB-17 = 浮层视口用硬编码常量导致工具条跑出屏幕） | [KNOWLEDGE_BASE.md](KNOWLEDGE_BASE.md) |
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

## 3. 坐标、显示与日志

| 词 | 意思 |
| --- | --- |
| points（逻辑像素） | NSH 里窗口位置、布局、`onLayout` 的坐标单位，随系统缩放变化 |
| 物理像素 | 真实像素；抓屏接口（`freeze_screen`）返回的是物理像素，换算必须显式做 |
| DPI 缩放 | 本机为 200%：2560×1600 物理 → 1280×800 points（任务栏占 48，可用高 752） |
| 显示器逻辑 bounds | 显示器在 points 下的矩形；本机 `0,0,1280x800` |
| 虚拟桌面原点 | 多屏时坐标可为负，所有跨屏换算以它为基准 |
| 视口 / viewport | 浮层真正可用的范围 = 实测根视图尺寸 ∩ 显示器逻辑 bounds（`resolveOverlayViewport`） |
| `overlay_bar_layout` | 诊断日志行：记录一次工具条布局的 `mon`（显示器）/ `view`（视口）/ `sel`（选区）/ `bar`（主工具条）/ `sub`（二级样式条） |
| `subMeasured` | 日志字段：`0` = 二级样式条还没量到真实宽度、用的是估算；`1` = 已用 `onLayout` 实测 |
| `viewer_launch.log` | 诊断日志，位于 `%LOCALAPPDATA%\PixWit\viewer_launch.log`，实机验收靠它核对落点 |

## 4. 代码标识符对照

| 界面/领域词 | 代码标识 |
| --- | --- |
| 遮罩 | `RegionSelectorOverlay` |
| 冻结帧 | `freeze_screen`（物理像素 1:1 不降采样） |
| 尺寸药丸 | `sizePill` |
| 悬浮胶囊 | `showFloatingCapsule`（偏好设置开关）、`MainCapsuleView` |
| 贴图 | `StickyNote`、`openStickyNoteWindow` |
| 录屏状态条 | `RecordingBarView` |
| 长截图控制条 | `ScrollCaptureBarView` |
| 查看器 | `ViewerWindow` |
| 画廊 | 历史画廊窗口（SQLite WAL 索引 + 缩略图队列） |
