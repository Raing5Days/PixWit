---
title: 离线 OCR
description: PixWit 本地离线 PaddleOCR 文字识别、模型依赖与使用限制
---

# 离线 OCR

PixWit 的 OCR 仅在本地运行：使用 PaddleOCR ONNX 模型与 `onnxruntime`，不联网、不上传图片。当前版本**不包含**百度 OCR 或任何云端 OCR 服务。

## 使用入口

- **截图标注栏**：按下当前截图快捷键（默认 `Alt+W`）并框选文字区域后，在工具栏触发 OCR；结果可复制。
- **图片查看器**：打开图片后使用 OCR 面板识别；可切换 Markdown / 纯文本、复制当前视图并导出 `.md`；结果附带启发式标题、段落、列表、对齐表格、代码围栏与基础 Unicode 数学符号转 LaTeX。
- **本地解读**：查看器后期工具「本地解读」可输出版面尺寸/格式/平均色与本地 OCR Markdown（离线生成，不联网）。
- **历史搜索**：已识别并关联的 OCR 文本可被历史画廊搜索命中。

## 本地依赖

离线 OCR 需要以下文件，置于程序目录或 `%LOCALAPPDATA%\PixWit`：

- `onnxruntime.dll`（ONNX Runtime）
- PP-OCR 检测/识别模型与字典文件（例如 `det.onnx`、`rec.onnx`、`cls_infer.onnx`、`ocr_dict.txt` 等）
- VC++ x64 运行库

在「偏好设置 → 运行环境与离线依赖」中可检查 ONNX Runtime 与 PP-OCR 是否齐全，并打开依赖目录。缺少模型或运行库时 OCR 会提示不可用，其他功能不受影响。

## 提高识别率

- 文字清晰、字号较大时效果更佳；可先放大图片再识别。
- 尽量只框选文字区域，减少复杂背景或装饰字体干扰。
- 黑字白底等高对比度文本通常更稳定。

手写字体、艺术字体、过于模糊或过小文字会影响识别准确率。截图选区菜单 OCR 当前提供纯文本，查看器/编辑器 OCR 提供启发式 Markdown、基础 LaTeX、表格及图区块裁剪导出，复杂公式、表格和图文混排质量仍需改进。文档化输出和质量分别由 [#5](https://github.com/Raing5Days/PixWit/issues/5)、[#19](https://github.com/Raing5Days/PixWit/issues/19) 跟踪，按用户决定延期。完整翻译链路由 [#37](https://github.com/Raing5Days/PixWit/issues/37) 跟踪。当前不提供在线翻译、云端 AI 图像解读或二维码/条码扫描。
