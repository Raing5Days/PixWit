# PixWit 文档站（VitePress）

本目录根部的 VitePress 工程用于生成 PixWit 使用手册站点；文档正文与静态资源位于 `docs/`，主题组件位于 `docs/.vitepress/theme/`。

## 本地开发与构建

```bash
npm install
npm run dev       # 本地预览，默认地址 http://localhost:5173/PixWit/
npm run build     # 生成静态站点到 docs/.vitepress/dist
npm run preview   # 本地预览构建产物
```

站点 `base` 在 `docs/.vitepress/config.ts` 中配置为 `/PixWit/`，对应 GitHub Pages 项目页 `https://raing5days.github.io/PixWit/`。

## 内容结构

- `docs/index.md`：首页
- `docs/download.md`：下载页（读取 `docs/public/latest.json`）
- `docs/guide/index.md`：手册导航与快速上手
- `docs/guide/installation.md`：安装、本地依赖与数据路径
- `docs/guide/screenshot.md`：截图、标注、拾色、滚动长截图与贴图
- `docs/guide/screenshot-hist.md`：历史画廊与统一查看器
- `docs/guide/recording.md`：WGC/WASAPI 录屏
- `docs/guide/image.md`：图片查看器与快编
- `docs/guide/video.md`：视频查看与内嵌剪辑
- `docs/guide/ocr.md`：本地离线 OCR
- `docs/guide/shortcuts.md`：快捷键总表
- `docs/guide/tips.md`：使用技巧
- `docs/guide/faq.md`：常见问题
- `docs/USER_GUIDE.md`：仓库内的完整中文使用手册
- `docs/public/latest.json`：下载页版本与链接数据（结构说明见 `docs/public/README.md`）

旧版 Qt/CMake/Inno Setup 构建发布脚本、旧网站静态页、百度 OCR/云端 AI/翻译/表格提取/智能解读页面，以及 `F1`/`F3`/`F6`/`F7` 快捷键说明均已从当前分支移除。当前功能以应用实际实现和 [KANBAN.md](KANBAN.md) 为准。

## 部署

`.github/workflows/deploy.yml` 在推送到 `perf/optimization` 时构建并部署到 GitHub Pages。发布新版本时，请同步更新：

1. `docs/public/latest.json` 与 `package.json` 中对应版本信息（如有）；
2. README、`docs/download.md`、`docs/USER_GUIDE.md` 与相关手册页；
3. GitHub Release 附件与 SHA-256。

## 链接约定

- 站内链接使用相对路径或 VitePress 路由，不要写死 `pixwit.cn` 或旧域名。
- 项目相关外链统一指向 `https://github.com/Raing5Days/PixWit`；上游归属链接保留 `https://github.com/yun-cun-li/PixWit`。
- 文档站配置 `appearance: 'dark'`，不提供旧文档中的独立明暗主题切换入口。
