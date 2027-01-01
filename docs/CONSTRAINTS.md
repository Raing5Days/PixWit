# PixWit 工程约束库（硬约束与 PR 检查单）

> 本文件记录必须遵守的非协商约束。变更前先检索条目（按编号或名称都行）；若确需调整，必须在 Issue 中说明原因并经用户确认，不能静默放宽。
> 编号说明：D 节的「先 Issue 再 PR，合并要我批准」已按用户要求改用可读名称，不再使用旧编号 `C-22`；历史 PR、评论或提交里的 `C-22` 指的就是这一条。
> 关联知识库：[KNOWLEDGE_BASE.md](KNOWLEDGE_BASE.md)；领域词汇：[GLOSSARY.md](../GLOSSARY.md)；工程速查（编号、命令、坐标与日志字段）：[WORKFLOW_REFERENCE.md](WORKFLOW_REFERENCE.md)；NSH 平台细节：[NSH_KNOWLEDGE_BASE.md](https://github.com/Raing5Days/PixWit/blob/perf/optimization/docs/NSH_KNOWLEDGE_BASE.md)；任务状态与验收记录统一见 [GitHub Issues](https://github.com/Raing5Days/PixWit/issues)。
> 最近更新于 2026-12-27。

## A. 产品与安全边界

- **C-01 唯一全局采集快捷键**：全应用只能注册一个全局截图快捷键（默认 `alt+w`，用户可在偏好设置修改并持久化 `captureShortcut`）。录屏标注期间的临时 `Esc` 是模式快捷键，不是第二个采集热键。
- **C-02 功能范围**：不新增二维码/条码扫描；OCR 保持本地离线，不接云端 OCR/AI；尊重持久化 `showFloatingCapsule`（关闭后仅托盘/快捷键入口）。
- **C-03 受保护目标**：
  - 禁止重建、恢复或覆盖已授权卸载的旧闭源 `C:\Users\wty80\AppData\Local\PixWit\PixWit.exe`；
  - 正式版路径是 `C:\Users\wty80\AppData\Local\Programs\PixWit\PixWit.exe`；
  - 不得 stage/commit/revert 预先存在的根 `.gitignore` 中 `.openbitfun/` 本地条目。
- **C-04 查看/编辑解耦**：打开图片或视频默认是纯查看/播放；只有用户主动点击编辑/按 `E` 才进入内嵌编辑并启动 probe/胶片/波形/导出等重资源。视频默认打开不得先跑 ffprobe/抽帧。
- **C-05 原子落盘语义不回退**：录屏中/封装中写 `.pixwit-tmp` 暂存，校验成功后再同卷原子 rename 为最终文件；失败/取消/异常退出清理暂存，不静默覆盖同名文件。

## B. 前端（NSH TSX）约束

- **C-06 手势坐标**：凡拖拽内容带 `translate/scale/rotate`，必须用 `pageX/pageY` 等 surface 坐标或按下瞬间不可变快照计算；禁止使用相对于被变换子视图的 `locationX/Y`，禁止对实时窗口 bounds 累加局部 delta。进度条/时间线/滑块的拖动必须在按下时快照轨道左缘 `pageX - locationX`，后续移动与松手统一按 `pageX - origin` 映射轨道坐标。参考 KB-01。
- **C-07 命中与指针穿透**：随变换移动的视觉子层设 `pointerEvents: "none"`；手势舞台保持稳定目标；外层轨道/遮罩需要 `pointerEvents: "box-only"`，且轨道、填充、滑块等所有视觉子层必须显式 `pointerEvents: "none"`，不能只依赖父级 `box-only`；关键拖拽轨道在 capture 阶段接管开始/移动事件；按钮与拖拽抓手必须是兄弟节点；时间线胶片条/缩略图不能成为拖动命中目标；承载手势的轨道宿主不得放在读取播放时间的响应式重建闭包中，Windows 鼠标的 `onMouseMove`/`onMouseUp` 必须由覆盖轨道与 HUD 的公共祖先兜底。参考 KB-02。
- **C-08 主题响应式**：不得在 NSH 组件顶层写 `const T = getTheme()` 并长期缓存；窗口根节点内每次渲染读取当前主题，保证已打开窗口切换主题即时刷新。
- **C-09 成对语义颜色**：缩略图徽标、时长角标、工具条、HUD 等浮层必须成对定义底/前景 token；禁止只把前景色反转为深色而保留深色底。禁用态按钮同样必须成对切换底色与前景（如 `bgSubtle` + `textSecondary`），禁止在浅色禁用底上继续使用白色 `textOnAccent`。浅色模式需保持文字/图标可读对比度与主题色低饱和 tinted 层次。参考 KB-06。
- **C-10 窗口选项显式优先**：依赖 `WindowOptions` 纯模块（`windowOptions.ts`）并写契约测试；overlay 显式声明 `pointerEvents/focusable/activate/closeOnEscape`；带子模式的窗口不得依赖宿主 `closeOnEscape: true`，由组件层分层处理 Esc。参考 KB-07。
- **C-11 稳定媒体源**：`<Video>` 的 `src` 与视频/图片分支必须由独立稳定信号驱动，不得依赖频繁变化的画廊数组/选中索引/加载回调回写；`onLoad` 幂等，非必要不 `seek(0)`。参考 KB-05。
- **C-12 列表布局与缓存**：网格 padding/gap 使用 `List.contentStyle` 并与 `computeGridColumns` 共用间距常量；异步封面缓存键包含路径+mtime+尺寸，失败必须回报，不在查看主链路提前抽帧。参考 KB-12。
- **C-13 文件选择器**：使用自研 `FolderPickerWindow`/`VideoPickerWindow`，不退回 WinForms 系统对话框。

## C. 原生引擎（Rust / Win32 / FFI）约束

- **C-14 UI 线程零阻塞**：禁止在 UI 线程同步执行 UIA/MSAA COM 遍历、目录全量索引/解码、SQLite 建索引、OCR 推理、视频探测/抽帧/导出、系统打印、图片解码/剪贴板转换、编辑预览与确认保存，统一走后台 worker，FFI 只暴露异步 request/poll（或等价非阻塞），并移除易误用的同步导出。透视矫正已按用户决定移除。参考 KB-03。
- **C-15 异步 latest-wins 与清理**：可取消的后台请求合并为 latest-wins，带 generation/requestId，用户明确确认的文件保存应继续完成，切图后仅丢弃其界面回写。切项/关闭/取消递增版本并丢弃过期结果；失败与取消必须清理 staging/临时状态。托盘常驻时必须覆盖宿主关闭与开窗失败；先解除原窗口所有权再关闭，不能让迟到事件取消新会话。贴图独立持有像素，关闭采集条须停止采集并保留已启动的录制收尾。预取并发、缩略图队列及结果缓存均须设上限；原生句柄在早退、异常或成功转交时仅释放一次。参考 KB-04。
- **C-16 录制时钟与收尾**：音视频共用 QPC 活动时钟与 StartGate，暂停不计时，停止先冻结同一时间戳再 flush；`stop_recording` 立即返回，收尾在后台；退出必须同步等待活跃 finalize、后台清理与终态日志，空闲态不得误等历史结果；优化性能前先分段测量并记录基线；finalize 必须通过 `RecordFinalizeStatus.timings` 或 `%LOCALAPPDATA%\PixWit\viewer_launch.log` 暴露 `worker_join/audio_flush/muxing/validating/saving/done` 耗时，audio flush 仅计自身 flush/join，不得包含 worker 等待。成功原子提升后允许延迟清理 staging，失败/异常路径不得延迟清理。启动残留清理以无活跃 recorder、cleanup 和 log 为条件，不依赖本进程曾有结果。成功后清理失败必须经独立、一次性消费的警告队列送达 UI，并保留最终文件成功状态、最终路径和残留目录；队列不得随下次录制重置。queue 在 finalize 入口固定，panic/spawn 失败必须分别测量资源回收与一次同步清理，中断且未完成测量的阶段用 null/na。参考 KB-08。
- **C-17 Windows 坐标/DPI/窗口与剪贴板**：多屏使用虚拟桌面原点（允许负坐标）；冻结预览严格 1:1 物理像素不降采样；DWM 可见框用 `DWMWA_EXTENDED_FRAME_BOUNDS`；UIA 缓存设 TTL 滑动续期与硬上限，负结果退避。选区裁剪换算视口由「实测根视图尺寸 ∩ 显示器逻辑 bounds」求出（`resolveOverlayViewport`），而所有浮动菜单（主工具条、二级样式条、OCR 面板、拾色器）必须收敛在扣除任务栏后的 `resolveOverlaySafeArea` 内；热复用遮罩不得用整屏尺寸覆盖实测 `overlayMeasuredBounds`，未实测前的预估尺寸必须宁宽勿窄，多屏匹配使用中心点严格包含并绑定 `WindowOptions.display`。Win32 `OpenClipboard` 必须带有限退避重试，选区提交与显式复制不得背靠背双写剪贴板。参考 KB-11、KB-17、KB-20。
- **C-18 文件关联与实例**：开发宿主不写入 HKCU 关联命令，走 `dev-open-bridge.vbs` + `open_queue`；正式版注册 `PixWit.exe "%1"` 并保留单实例转发；队列兼容 UTF-8 与 UTF-16LE/BE，过期条目跳过。参考 KB-09。
- **C-19 OCR/媒体输入可信边界**：OCR 只按请求传入的路径解码，不读剪贴板；异步画廊刷新/直开合并后必须按当前显示路径重映射选中索引，缺项时重载或退出，禁止保留旧数字索引指向新文件；OCR 发起前确认显示图片与选中项一致，结果应用前校验路径/requestId，导出同一会话数据；查看器旋转或未保存预览后的图片复制必须以当前显示数据为源，0° 预览也需可复制，后台完成前及写入剪贴板前校验显示路径与选中路径一致，切图/关闭时作废 requestId。不引入网络请求或云模型。参考 KB-10/KB-14。

## D. 验证、流程与文档约束

- **C-20 无头验证门槛**：在 `app/` 下执行 `nsh check` 与 `nsh test`；涉及 Rust 改动执行 `cargo test`；无头沙盒无法覆盖 HWND/焦点/输入循环的部分必须补纯函数/契约测试，不得以“测试通过”代替实机验收。CI 导出 JUnit 前先创建报告父目录，并核对测试命令退出码、报告内容与上传结果，避免测试全部通过但报告写入失败。`nsh/test` 的 `modules` 函数桩返回 Promise（即使原生导出同步），前端调用桩函数必须 `await` 或处理 thenable，不能直接 `Boolean(fn())`；参考 KB-18。
- **C-21 实机验收边界** `nsh run` 只用于用户明确要求的实机检查。可见 UI、拖拽、主题、录屏、性能等收口必须经用户实机确认，并将结果记录在对应 Issue 或 PR。
- **先 Issue 再 PR，合并要我批准**：Bug 先记录复现/期望/坐标再修；代码修复走独立分支 + PR，PR 描述包含根因、修法、命中的知识库与约束条目、验证命令与未测项；未获用户明确同意不自行合并 PR。
- **C-23 三处同步** 行为或约束变化要同步更新代码、回归测试，以及对应 Issue、本约束库或知识库中的记录。任务进度统一在 GitHub Issues 维护。
- **C-24 提交卫生**：只 stage 明确文件；不夹带 `.gitignore` 预置修改或临时文件；提交信息说明行为变化；保护用户正在运行的实例并明确开发版/正式版区别。
- **C-25 文档与发布对齐**：README/README_EN/USER_GUIDE/发布说明出现入口或范围变化时同步更新；发布/替换正式版前核对分支、commit、构建产物哈希、启动项/关联与进程状态。
- **C-26 NSH 0.11 基线与混沌测试**：项目 NSH 工具链基线为 `0.11.0`；CI 必须固定安装 v0.11.0 并校验 SHA-256 `3872f4cb9644823488c3324f5f98fb683cda577813d0f3163d3d110a228822f6`，`rust-cache` 缓存键随 NSH 版本更新。`Input` 承载文件名/路径/数字/标注文本/搜索词时必须显式 `autoCorrect={false}`（0.11 在 Windows 默认开启即时拼写纠正）。新代码 `tooltip` 必须传 `nsh/base` 的 `<Tooltip>` 元素，不得传字符串（`JSX.Element` 含 `string`，`nsh check` 拦不住，运行时静默失效并打 warn）。混沌测试（`nsh-chaos run app --seeds 100`）配置禁止开启 `open.platform="windows"` 等真实桌面集成副作用，必须对 `pixwit-native` 的抓屏/窗口枚举/日志等原生副作用打桩，无 `<Text>` 的纯图标窗口必须关闭 `maxBlank`；不得靠放宽探针、oracle 或不变量来掩盖失败；混沌/无头结果不替代实机验收。参考 KB-15、NSH 知识库 §9。

## E. 修复前自检

- [ ] 已搜索 `KNOWLEDGE_BASE.md` / `CONSTRAINTS.md`，记录命中的知识库与约束条目（名称或编号）
- [ ] 已明确复现路径、期望行为、当前代码坐标；未保留原图/样本时先补充 fixture
- [ ] 根因是架构/平台原因时，不只在症状处打补丁
- [ ] 为根因补了可失败的回归测试（不是只测 happy path）
- [ ] 检查了异步取消、切项、关闭窗口、失败回退边界
- [ ] 检查深色/浅色/跟随系统与多套主题色（涉及 UI 时）
- [ ] 无头验证通过，并列出实机验收步骤；未把无头通过当作实机完成
- [ ] 如产生新约束或新模式，已更新知识库、约束库及对应 Issue
