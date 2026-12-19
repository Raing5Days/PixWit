<template>
  <section class="community-section">
    <h2 class="community-title">参与与反馈</h2>
    <p class="community-desc">
      问题反馈、版本更新与源码请通过 GitHub 获取；本分支基于上游项目的 GPL-3.0 许可继续分发。
    </p>
    <div class="community-links">
      <a
        class="community-link"
        href="https://github.com/Raing5Days/PixWit"
        target="_blank"
        rel="noopener"
      >
        GitHub 仓库
      </a>
      <a
        class="community-link"
        href="https://github.com/Raing5Days/PixWit/issues"
        target="_blank"
        rel="noopener"
      >
        问题反馈
      </a>
      <a
        class="community-link"
        href="https://github.com/Raing5Days/PixWit/releases"
        target="_blank"
        rel="noopener"
      >
        发布记录
      </a>
      <a
        class="community-link"
        href="https://github.com/yun-cun-li/PixWit"
        target="_blank"
        rel="noopener"
      >
        上游项目
      </a>
    </div>
  </section>
</template>

<style scoped>
.community-section {
  max-width: 900px;
  margin: 0 auto;
  padding: 2.5rem 1.5rem 4rem;
  text-align: center;
}

.community-title {
  font-size: 1.75rem;
  font-weight: 800;
  margin-bottom: 0.75rem;
  color: var(--vp-c-text-1);
}

.community-desc {
  color: var(--vp-c-text-2);
  line-height: 1.7;
  margin-bottom: 1.5rem;
}

.community-links {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.75rem;
}

.community-link {
  padding: 0.65rem 1.25rem;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  text-decoration: none;
  font-weight: 600;
  transition: border-color 0.2s, color 0.2s, background 0.2s;
}

.community-link:hover {
  color: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}
</style>
