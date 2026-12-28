# PixWit 工程速查（代号 · 流程 · 坐标与日志）

> 领域词本身见根目录 [GLOSSARY.md](../GLOSSARY.md)；本文件只收仓库里出现的编号、命令、路径、日志字段与代码标识符。
> 权威定义仍在各自文档；本表只做速查，冲突时以 [CONSTRAINTS.md](CONSTRAINTS.md) / [KNOWLEDGE_BASE.md](KNOWLEDGE_BASE.md) / [USER_GUIDE.md](USER_GUIDE.md) 为准。
> 最近更新于 2026-12-28。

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
| `nsh test` | 无头测试，在 `app/` 下跑（当前 205 项） |
| `nsh run` | 起**开发版**：本地开发宿主 + 热重载，仅用户明确要求实机检查时才用 |
| `nsh package --target windows` | 打发布产物；**只有用户说发版才做** |
| 无头验证 | 在沙盒里跑、不弹真实窗口；通过 ≠ 实机通过 |
| 实机验收 | 用户在真实桌面上手确认，结论写回 Issue |
| 开发版 | `nsh run` 起的调试实例（`app/.nsh/rust/target/debug` 下的宿主），不写 HKCU 文件关联 |
| 正式版 | `C:\Users\wty80\AppData\Local\Programs\PixWit\PixWit.exe`，由 release 构建 |
| squash 合并 | 把一个 PR 的多个提交压成一条提交进默认分支 |
| CI | 两个 job：`Docs and CI checks`（文档/脚本/空白检查）、`Windows headless checks`（`nsh check` + `nsh test` + Rust 测试） |

### 2.1 发版流程（GitHub Actions `Release Build`）与定时巡检基准

**标准发版步骤**（仅用户明确要求发版时执行，产物构建走 CI，不在本地覆盖正式版）：

1. 同步版本号（标签格式固定为 `v<version>-nsh.<build>`）：
   - `app/nsh.json`：同时递增 `version`（如 `2.3.0`）与 `build`（如 `6`）。`app/scripts/release-checks.mjs` 的 `validateReleaseVersion` 要求两者都严格大于上一发布标签；且 `release.yml` 要求标签为 `v{version}-nsh.{build}` 且尚未存在。
   - `app/assets/PixWit.manifest`：`assemblyIdentity` 的 `version` 改为 `<version>.<build>`（如 `2.3.0.6`）。
   - `README.md` / `README_EN.md` / `docs/USER_GUIDE.md` / `docs/BENCHMARK_V2.md` / `docs/NSH_KNOWLEDGE_BASE.md`：同步版本号、下载链接（`PixWit-<version>-windows-x64.zip` 与 tag 链接），有入口或范围变化时按 C-25 同步功能描述。
2. 本地预检：`node --test .github/tests/ci-cache.test.mjs .github/tests/docs-tracking.test.mjs app/scripts/release-checks.test.mjs`，以及 `git fetch origin --tags` 后核对 `validateReleaseVersion` 通过。只 stage 明确文件，**不夹带根 `.gitignore` 本地改动**，不手动打 tag。
3. 在默认分支 `perf/optimization` 提交 `chore(release): prepare vX.Y.Z-nsh.N` 并 `git push origin perf/optimization`（会连同已批准提交的待发功能一起发布）。
4. 触发工作流（tag、安装器、签名 `latest.json`、Latest 标记都由工作流创建）：
   ```bash
   gh workflow run release.yml --repo Raing5Days/PixWit --ref perf/optimization \
     -f tag=vX.Y.Z-nsh.N -f title="PixWit vX.Y.Z-nsh.N · 简述" -f notes="Markdown 发布说明"
   gh run list --repo Raing5Days/PixWit --workflow release.yml --limit 1 --json databaseId,headSha,status
   ```
5. 构建成功并核对 Release 已发布为 Latest 后，更新 README 便携包哈希并单独提交：
   - 下载 `PixWit-<version>-windows-x64.zip` 实测 `sha256sum`，并与 `gh release view <tag> --repo Raing5Days/PixWit --json assets` 中该资产的 `digest`（`sha256:...`）交叉核对一致。
   - 替换 `README.md` 的 `> 下载包 SHA-256：\`...\`` 与 `README_EN.md` 的 `> ZIP SHA-256: \`...\``，只提交这两个文件并推送：`docs: update portable ZIP SHA-256 for vX.Y.Z-nsh.N`。

**Release Build 实测耗时基准**（作为以后定时巡检的判据）：

- 缓存命中基准来源：run `52235600899`（`v2.3.0-nsh.6`，2026-12-28）全流程 **8 分 35 秒**（Job 计时 8 分 29 秒，`run_started_at 05:57:58Z` → 完成 `06:06:33Z`）：
  - 环境初始化（Set up/Checkout/Node/Rust）：26s
  - 恢复 Rust 缓存（Cache hit）：1m32s
  - 安装 NSH 0.11.0 + Inno Setup 6：8s
  - `Build signed release package`（含 `nsh check`、`nsh test`、`cargo test --locked`、`nsh package`、mt.exe 清单、Inno 安装器与更新签名）：**5m58s**
  - 上传发布 5 个附件：19s；远端 `latest.json` 校验与收尾：约 4s
- 冷缓存基准来源：run `52067063652`（`v2.2.0-nsh.5`）**58 分 43 秒**；Job 配置 `timeout-minutes: 60`，冷缓存很接近超时上限。
- 排队参考：本次触发后 5 秒开始执行（Runner 无排队）。

**定时巡检规则（每次跑 release 后必须执行）**：

1. 触发后立即记录 `runId` 与触发时间戳，使用**定时任务（Cron）或间隔轮询**持续检查，不要只挂一个一次性长阻塞命令后就不管。推荐每 **3～5 分钟**轮询一次：
   ```bash
   gh run view <runId> --repo Raing5Days/PixWit --json status,conclusion,jobs \
     --jq '{status,conclusion,active:[.jobs[].steps[]?|select(.status=="in_progress")|.name]}'
   ```
2. 按基准判断与升级处理：
   - 触发后 **>3～5 分钟仍 `queued` / `waiting`**：查 GitHub Runner 排队情况。
   - 日常缓存命中场景（预期 **8～12 分钟**）：
     - 跑到 **15 分钟**仍未完成：主动查看当前 in_progress step 及已耗时步骤（`gh run view <runId> --repo Raing5Days/PixWit`），判断是否卡在缓存下载或测试。
     - 跑到 **20 分钟**仍未完成：按异常处理，拉取当前步骤日志（`gh api repos/Raing5Days/PixWit/actions/jobs/<jobId>/logs`）排查并告知用户，不要继续盲等。
   - 冷缓存 / 依赖或工具链变更场景：40～50 分钟仍属预期；接近 **60 分钟**重点关注 job timeout。
   - 一旦发现 `conclusion` 为 `failure` / `cancelled` / `timed_out`：立即停止等待，拉失败 step 日志定位原因并汇报用户。
3. 轮询到 `completed` + `conclusion=success` 后完成收尾核验：Release 非 draft、已标 Latest、5 个资产齐全、远端 `latest.json` 可下载且 `version` 正确，然后执行第 5 步更新 README SHA-256 并推送。
4. 后台监听脚本实现注意（2026-12-28 实测踩坑）：Windows PowerShell 5.1 下不要用 `*>> file` 直接重定向 `gh run watch` 这类原生进程的长时输出（易因缓冲/管道句柄导致日志停更、脚本假死），改用短超时轮询 `gh run view` 或 Python 循环并主动 flush；`.ps1` 脚本须保存为**带 BOM 的 UTF-8**（否则中文路径/正则字面量乱码），路径优先用 `$PSScriptRoot` 推导。释放脚本前用 `Get-Process -Id <pid>` 确认旧监听进程已退出，避免与手动收尾重复提交。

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
