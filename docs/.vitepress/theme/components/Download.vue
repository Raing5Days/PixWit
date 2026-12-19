<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { withBase } from 'vitepress'

interface DownloadEntry {
  name: string
  description: string
  url: string
  size?: string
}

interface LatestConfig {
  version: string
  releaseDate?: string
  releaseNotes?: string
  sha256?: string
  downloads?: {
    windowsPortable?: DownloadEntry
  }
  releasePage?: string
  allReleases?: string
}

const fallback: LatestConfig = {
  version: '2.1.7-nsh.1',
  releaseDate: '2026-12-19',
  releaseNotes: '统一视频查看器与按需内嵌剪辑、WGC/WASAPI 异步录屏、贴图局部裁剪与 13 项媒体文件关联。',
  sha256: 'a03073451acab18277bc2cc7c78880ccd925711f1d29d7a3407d421fe243e085',
  downloads: {
    windowsPortable: {
      name: 'Windows x64 便携包',
      description: '解压即用，无需安装；包含 PixWit.exe、nsh/ 与许可证文件，本地媒体依赖按需配置。',
      url: 'https://github.com/Raing5Days/PixWit/releases/download/v2.1.7-nsh.1/PixWit-v2.1.7-nsh.1-windows-x64.zip'
    }
  },
  releasePage: 'https://github.com/Raing5Days/PixWit/releases/tag/v2.1.7-nsh.1',
  allReleases: 'https://github.com/Raing5Days/PixWit/releases'
}

const latest = ref<LatestConfig>(fallback)

onMounted(async () => {
  try {
    const response = await fetch(withBase('/latest.json'))
    if (!response.ok) return
    const data = await response.json() as LatestConfig
    latest.value = {
      ...fallback,
      ...data,
      downloads: {
        ...fallback.downloads,
        ...(data.downloads ?? {})
      }
    }
  } catch {
    // 网络或静态配置不可用时继续使用内置版本信息
  }
})

const entry = computed(() => latest.value.downloads?.windowsPortable ?? fallback.downloads!.windowsPortable!)
const releasePage = computed(() => latest.value.releasePage ?? fallback.releasePage!)
const allReleases = computed(() => latest.value.allReleases ?? fallback.allReleases!)
</script>

<template>
  <div class="download-section">
    <div class="download-cards">
      <div class="download-card recommended">
        <span class="download-badge">最新便携版</span>
        <h3 class="download-title">{{ entry.name }} · v{{ latest.version }}</h3>
        <p class="download-desc">{{ entry.description }}</p>
        <p v-if="latest.releaseDate" class="download-info">发布日期：{{ latest.releaseDate }}</p>
        <p v-if="latest.sha256" class="download-info download-sha">
          SHA-256：<code>{{ latest.sha256 }}</code>
        </p>
        <div class="download-actions">
          <a class="download-btn" :href="entry.url" target="_blank" rel="noopener">
            下载 ZIP
          </a>
          <a class="download-btn download-btn-secondary" :href="releasePage" target="_blank" rel="noopener">
            查看 Release 说明
          </a>
          <a class="download-link" :href="allReleases" target="_blank" rel="noopener">
            全部版本与历史发布
          </a>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.download-actions {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  margin-top: auto;
}

.download-actions .download-btn {
  display: block;
  box-sizing: border-box;
  text-decoration: none;
  text-align: center;
}

.download-btn-secondary {
  background: transparent;
  color: var(--vp-c-brand-1);
  border: 1px solid var(--vp-c-brand-1);
  box-shadow: none;
}

.download-btn-secondary:hover {
  background: var(--vp-c-brand-soft);
  box-shadow: none;
}

.download-link {
  color: var(--vp-c-text-2);
  font-size: 0.9rem;
  text-decoration: none;
}

.download-link:hover {
  color: var(--vp-c-brand-1);
  text-decoration: underline;
}

.download-sha code {
  word-break: break-all;
}
</style>
