import { defineConfig } from 'vitepress'

const siteUrl = 'https://raing5days.github.io/PixWit'
const repoUrl = 'https://github.com/Raing5Days/PixWit'
const releaseTag = 'v2.1.7-nsh.1'
const releaseUrl = `${repoUrl}/releases/tag/${releaseTag}`

export default defineConfig({
  title: 'PixWit',
  description: 'PixWit NSH · Windows 截图、录屏与高性能媒体查看器',
  lang: 'zh-CN',
  base: '/PixWit/',
  cleanUrls: true,
  srcExclude: ['USER_GUIDE.md', 'NSH_KNOWLEDGE_BASE.md', 'BENCHMARK_V2.md'],
  appearance: 'dark',
  head: [
    ['link', { rel: 'icon', href: '/PixWit/favicon.ico' }],
    ['meta', {
      name: 'keywords',
      content: 'PixWit,Windows截图,屏幕录屏,滚动长截图,贴图,离线OCR,图片查看器,视频查看器,视频剪辑,WGC,WASAPI'
    }],
    ['meta', { property: 'og:type', content: 'website' }],
    ['meta', { property: 'og:site_name', content: 'PixWit' }],
    ['meta', { property: 'og:title', content: 'PixWit - Windows 截图、录屏与媒体查看器' }],
    ['meta', {
      property: 'og:description',
      content: '基于 NSH + Rust 重构的 Windows 截图、录屏与高性能媒体查看器：Alt+W 极速截图、WGC/WASAPI 录屏、本地离线 OCR、图片与视频统一查看。'
    }],
    ['meta', { property: 'og:url', content: `${siteUrl}/` }],
    ['meta', { property: 'og:image', content: `${siteUrl}/logo.svg` }],
    ['meta', { property: 'og:locale', content: 'zh_CN' }],
    ['meta', { name: 'twitter:card', content: 'summary' }],
    ['meta', { name: 'twitter:title', content: 'PixWit - Windows 截图、录屏与媒体查看器' }],
    ['meta', {
      name: 'twitter:description',
      content: 'Alt+W 极速截图、WGC/WASAPI 录屏、离线 OCR 与图片/视频统一查看器。'
    }],
    ['meta', { name: 'author', content: 'Raing5Days' }],
    ['meta', { name: 'robots', content: 'index, follow' }],
    ['script', { type: 'application/ld+json' }, JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      'name': 'PixWit',
      'alternateName': 'PixWit NSH Fork',
      'softwareVersion': releaseTag,
      'applicationCategory': 'UtilitiesApplication',
      'operatingSystem': ['Windows 10 (1809+) x64', 'Windows 11 x64'],
      'description': 'Windows 截图、录屏与高性能媒体查看器，支持 Alt+W 极速截图、控件吸附、滚动长截图、贴图、WGC/WASAPI 录屏、本地离线 OCR 以及图片/视频统一查看与按需剪辑。',
      'url': `${siteUrl}/`,
      'downloadUrl': releaseUrl,
      'license': 'https://www.gnu.org/licenses/gpl-3.0.html',
      'author': {
        '@type': 'Organization',
        'name': 'Raing5Days',
        'url': repoUrl
      },
      'isBasedOn': {
        '@type': 'SoftwareApplication',
        'name': 'PixWit',
        'url': 'https://github.com/yun-cun-li/PixWit'
      },
      'offers': {
        '@type': 'Offer',
        'price': '0',
        'priceCurrency': 'CNY'
      },
      'featureList': [
        'Alt+W 极速截图与 DWM/UIA/MSAA 窗口和控件吸附',
        '就地标注、撤销与 8× 拾色器',
        '纵向与横向滚动长截图',
        '1:1 置顶贴图、去底透明与局部裁剪',
        'WGC 硬件帧捕获与 WASAPI 系统声/麦克风混音录屏',
        'SQLite WAL 历史画廊与高性能统一媒体查看器',
        '视频原生播放与按需内嵌剪辑导出 MP4/GIF',
        '本地离线 PaddleOCR 文字识别',
        '6 套主题与图片/视频 13 项文件关联'
      ]
    })]
  ],
  transformHead({ pageData }) {
    const relative = pageData.relativePath
      .replace(/(^|\/)index\.md$/, '')
      .replace(/\.md$/, '')
    const canonical = `${siteUrl}/${relative ? `${relative}/` : ''}`
    return [
      ['link', { rel: 'canonical', href: canonical }],
      ['meta', { property: 'og:url', content: canonical }]
    ]
  },
  themeConfig: {
    logo: '/logo.svg',
    nav: [
      { text: '首页', link: '/' },
      { text: '使用手册', link: '/guide/', activeMatch: '/guide/' },
      { text: '下载', link: '/download' },
      { text: 'GitHub', link: repoUrl },
      { text: '问题反馈', link: `${repoUrl}/issues` }
    ],
    sidebar: [
      {
        text: '快速开始',
        items: [
          { text: '手册导航', link: '/guide/' },
          { text: '安装与运行', link: '/guide/installation' }
        ]
      },
      {
        text: '核心功能',
        items: [
          { text: '截图与贴图', link: '/guide/screenshot' },
          { text: '历史画廊与查看器', link: '/guide/screenshot-hist' },
          { text: '录屏', link: '/guide/recording' },
          { text: '图片查看与快编', link: '/guide/image' },
          { text: '视频查看与剪辑', link: '/guide/video' },
          { text: '离线 OCR', link: '/guide/ocr' }
        ]
      },
      {
        text: '参考',
        items: [
          { text: '快捷键', link: '/guide/shortcuts' },
          { text: '使用技巧', link: '/guide/tips' },
          { text: '常见问题', link: '/guide/faq' }
        ]
      }
    ],
    outline: {
      level: [2, 3],
      label: '本页目录'
    },
    docFooter: {
      prev: '上一页',
      next: '下一页'
    },
    editLink: {
      pattern: `${repoUrl}/edit/perf/optimization/docs/:path`,
      text: '在 GitHub 上编辑此页'
    },
    search: {
      provider: 'local'
    },
    socialLinks: [
      { icon: 'github', link: repoUrl }
    ],
    footer: {
      message: '基于 GPL-3.0 许可发布 · Fork 自 <a href="https://github.com/yun-cun-li/PixWit">yun-cun-li/PixWit</a>',
      copyright: 'Copyright © 2026 Raing5Days · PixWit NSH Fork'
    }
  }
})
