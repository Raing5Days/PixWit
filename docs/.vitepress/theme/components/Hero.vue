<script setup lang="ts">
import { withBase } from 'vitepress'
</script>

<template>
  <div class="hero-section">
    <h1 class="hero-title">PixWit</h1>
    <p class="hero-tagline">Windows 截图 · 录屏 · 高性能媒体查看器</p>
    <p class="hero-desc">
      基于 NSH + Rust 重构：<code>Alt+W</code> 极速截图与控件吸附、WGC/WASAPI 录屏、本地离线 OCR，以及图片与视频统一查看和按需剪辑。
    </p>
    <div class="hero-actions">
      <a
        class="hero-btn hero-btn-primary"
        href="https://github.com/Raing5Days/PixWit/releases/tag/v2.1.7-nsh.1"
        target="_blank"
        rel="noopener"
      >
        下载 v2.1.7-nsh.1
      </a>
      <a class="hero-btn hero-btn-secondary" :href="withBase('/guide/')">
        阅读使用手册
      </a>
    </div>
  </div>
</template>
