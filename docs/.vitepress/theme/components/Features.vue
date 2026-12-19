<script setup lang="ts">
import { withBase } from 'vitepress'

const features = [
  {
    tag: 'Alt+W',
    title: '极速截图与控件吸附',
    desc: '1:1 冻结画面，悬停吸附 DWM 窗口与 UIA/MSAA 子控件；8 手柄精调，空闲态 8× 拾色器。',
    link: '/guide/screenshot'
  },
  {
    tag: '标注',
    title: '就地标注与撤销',
    desc: '矩形、椭圆、箭头、直线、画笔、折线、序号步标、马赛克、模糊、智能涂抹、水印与文字。',
    link: '/guide/screenshot'
  },
  {
    tag: '长图',
    title: '滚动长截图',
    desc: '沿选区手动滚动驱动，纵向/横向两阶段拼接；无进展自动停止，支持 Esc 退出。',
    link: '/guide/screenshot'
  },
  {
    tag: '贴图',
    title: '桌面贴图与局部裁剪',
    desc: '1:1 无边框置顶，滚轮等比缩放、透明度切换、去底透明/恢复，Ctrl+X 框选局部裁剪。',
    link: '/guide/screenshot'
  },
  {
    tag: 'WGC',
    title: 'WGC / WASAPI 录屏',
    desc: '当前显示器、虚拟桌面或选区录制 MP4；系统声与麦克风双轨混音、共享 QPC 时钟、暂停与后台异步封装。',
    link: '/guide/recording'
  },
  {
    tag: '媒体',
    title: '统一历史画廊与查看器',
    desc: 'SQLite WAL 索引、原图 LRU 与后台缩略图；搜索、收藏与拖放打开，图片与视频共用一个高性能查看器。',
    link: '/guide/screenshot-hist'
  },
  {
    tag: 'MP4',
    title: '图片快编与视频剪辑',
    desc: 'JPG/WebP/ICO/单页 PDF 导出与尺寸压缩；视频点击「编辑」/E 才进入内嵌剪辑，保留一段或删中间一段导出 MP4/GIF。',
    link: '/guide/image'
  },
  {
    tag: 'OCR',
    title: '本地离线 OCR',
    desc: 'PaddleOCR ONNX 本地推理，不联网、不经过云端；在截图标注栏或查看器中识别并复制文字。',
    link: '/guide/ocr'
  }
]
</script>

<template>
  <section class="features-section">
    <h2 class="features-title">核心能力</h2>
    <div class="features-grid">
      <a
        v-for="feature in features"
        :key="feature.title"
        class="feature-card"
        :href="withBase(feature.link)"
      >
        <span class="feature-icon">{{ feature.tag }}</span>
        <h3 class="feature-title">{{ feature.title }}</h3>
        <p class="feature-desc">{{ feature.desc }}</p>
      </a>
    </div>
  </section>
</template>
