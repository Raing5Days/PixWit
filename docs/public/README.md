# 站点静态资源

本目录内容由 VitePress 原样复制到生成站点根目录（当前 `base` 为 `/PixWit/`）。当前只保留：

- `favicon.ico`：站点图标；
- `logo.svg`：导航栏 Logo 与 Open Graph 图片；
- `latest.json`：下载页数据源；
- `robots.txt`：爬虫规则。

## `latest.json` 字段

下载页组件（`docs/.vitepress/theme/components/Download.vue`）通过 `fetch(withBase('/latest.json'))` 读取本文件，并在读取失败时回退到组件内置的同一版本信息。

```json
{
  "version": "2.1.7-nsh.2",
  "releaseDate": "2026-12-21",
  "releaseNotes": "版本摘要",
  "sha256": "发布 ZIP 的 SHA-256",
  "releasePage": "GitHub Release 标签页 URL",
  "allReleases": "GitHub Releases 列表 URL",
  "downloads": {
    "windowsPortable": {
      "name": "显示名称",
      "description": "下载说明",
      "url": "ZIP 直链"
    }
  }
}
```

## 发布更新约定

1. 新版本发布后同步更新 `version`、`releaseDate`、`releaseNotes`、`sha256`、`releasePage` 与 `downloads.windowsPortable.url`；
2. 页面文档中所有下载链接应指向 GitHub Release，不再使用旧域名、网盘或 Gitee 链接；
3. 部署工作流不执行本目录下的旧服务器脚本。
