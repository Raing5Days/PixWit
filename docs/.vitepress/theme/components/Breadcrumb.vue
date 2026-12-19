<template>
  <nav v-if="breadcrumbs.length > 1" class="breadcrumb" aria-label="面包屑导航">
    <ol class="breadcrumb-list" itemscope itemtype="https://schema.org/BreadcrumbList">
      <li
        v-for="(item, index) in breadcrumbs"
        :key="item.path"
        class="breadcrumb-item"
        itemprop="itemListElement"
        itemscope
        itemtype="https://schema.org/ListItem"
      >
        <a
          v-if="index < breadcrumbs.length - 1"
          :href="item.path"
          class="breadcrumb-link"
          itemprop="item"
        >
          <span itemprop="name">{{ item.text }}</span>
        </a>
        <span v-else class="breadcrumb-current" itemprop="name">
          {{ item.text }}
        </span>
        <meta itemprop="position" :content="String(index + 1)" />
        <span v-if="index < breadcrumbs.length - 1" class="breadcrumb-separator" aria-hidden="true"> / </span>
      </li>
    </ol>
  </nav>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, withBase } from 'vitepress'

const route = useRoute()

interface Breadcrumb {
  text: string
  path: string
}

const breadcrumbs = computed<Breadcrumb[]>(() => {
  const path = route.path
  const crumbs: Breadcrumb[] = [
    { text: '首页', path: withBase('/') }
  ]

  if (path === '/' || path === '/index.html') {
    return []
  }

  const segments = path.split('/').filter(Boolean)

  segments.forEach((segment, index) => {
    const cleanSegment = segment.replace('.html', '')
    const currentPath = '/' + segments.slice(0, index + 1).join('/')
    crumbs.push({
      text: getPageTitle(currentPath, cleanSegment),
      path: withBase(currentPath)
    })
  })

  return crumbs
})

function getPageTitle(_path: string, segment: string): string {
  const titleMap: Record<string, string> = {
    'guide': '使用手册',
    'download': '下载',
    'screenshot': '截图与贴图',
    'screenshot-hist': '历史画廊与查看器',
    'recording': '录屏',
    'video': '视频查看与剪辑',
    'image': '图片查看与快编',
    'ocr': '离线 OCR',
    'installation': '安装与运行',
    'shortcuts': '快捷键',
    'tips': '使用技巧',
    'faq': '常见问题'
  }

  return titleMap[segment] || segment
}
</script>

<style scoped>
.breadcrumb {
  padding: 12px 24px;
  margin-bottom: 16px;
  background-color: var(--vp-c-bg-soft);
  border-radius: 8px;
  font-size: 14px;
}

.breadcrumb-list {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  list-style: none;
  margin: 0;
  padding: 0;
  gap: 6px;
}

.breadcrumb-item {
  display: flex;
  align-items: center;
  gap: 6px;
}

.breadcrumb-link {
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition: color 0.2s;
}

.breadcrumb-link:hover {
  color: var(--vp-c-brand-1);
  text-decoration: underline;
}

.breadcrumb-current {
  color: var(--vp-c-text-1);
  font-weight: 500;
}

.breadcrumb-separator {
  color: var(--vp-c-text-3);
  user-select: none;
}

@media (max-width: 768px) {
  .breadcrumb {
    padding: 8px 16px;
    font-size: 13px;
  }
}

.dark .breadcrumb {
  background-color: var(--vp-c-bg-soft);
}
</style>
