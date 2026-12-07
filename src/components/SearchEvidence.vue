<template>
  <section v-if="trace" class="search-evidence" aria-label="检索记录">
    <div class="evidence-heading">
      <strong>联网检索</strong>
      <span>{{ status }} · 搜索 {{ trace.searches }} 次 · 读页请求 {{ trace.pages }} 次</span>
    </div>
    <p v-if="trace.messages.length" class="evidence-message">{{ trace.messages[trace.messages.length - 1] }}</p>
    <details v-if="trace.sources.length || trace.messages.length > 1">
      <summary>{{ trace.sources.length ? `查看 ${trace.sources.length} 条来源与检索记录` : '查看检索记录' }}</summary>
      <p v-if="trace.sources.length">来源来自本题各模型的检索，不代表最终答案已核实。</p>
      <p v-if="sourcesWithoutText">{{ sourcesWithoutText }} 条来源只回传了链接，未回传摘要或正文。</p>
      <ol v-if="trace.sources.length">
        <li v-for="source in trace.sources" :key="source.url">
          <a :href="source.url" target="_blank" rel="noopener noreferrer">{{ sourceLabel(source) }}</a>
          <span v-if="source.cited" class="citation-label">模型引用</span>
          <small>{{ readableUrl(source.url) }}</small>
          <p v-if="source.snippet.trim()">{{ source.snippet.slice(0, 350) }}</p>
          <small v-else>仅来源链接 · 客户端未收到摘要</small>
          <small v-if="source.accessNotice">正文读取提示：{{ source.accessNotice }}</small>
        </li>
      </ol>
      <ul class="search-events"><li v-for="(message, i) in trace.messages" :key="i">{{ message }}</li></ul>
    </details>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { SearchSource, SearchTrace } from '../services/search'
const props = defineProps<{ trace?: SearchTrace; finished?: boolean }>()
const sourcesWithoutText = computed(() => props.trace?.sources.filter(s => !s.snippet?.trim()).length || 0)
const readableUrl = (url: string) => { try { return decodeURI(url) } catch { return url } }
const sourceLabel = (source: SearchSource) => {
  if (source.title && !/^https?:\/\//i.test(source.title)) return source.title
  try { return new URL(source.url).hostname + ' · 来源页面' } catch { return '来源页面' }
}
const status = computed(() => {
  const trace = props.trace
  if (!trace || trace.state === 'idle') return '本题尚未检索'
  if (trace.state === 'searching' && !props.finished) return '正在检索'
  if (trace.state === 'failed' || trace.state === 'searching') {
    return trace.sources.length ? '检索未完成，已保留来源' : '检索未完成，未取得来源'
  }
  if (!trace.sources.length) return '未取得检索来源'
  return sourcesWithoutText.value === trace.sources.length ? '仅有来源链接' : '已取得参考资料'
})
</script>

<style scoped>
.search-evidence { margin: 12px 0; padding: 16px; border: 1px solid var(--border-color, #85858540); border-radius: 12px; background: var(--bg-secondary, #88888808); font-size: 13px; line-height: 1.6; }
.evidence-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.evidence-heading span, .evidence-message, small { opacity: .75; }
summary { cursor: pointer; padding: 8px 0; }
li { margin: 8px 0; }
a { color: var(--primary-color, #357de8); overflow-wrap: anywhere; }
small { display: block; overflow-wrap: anywhere; }
p { margin: 6px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.search-events { font-size: 12px; opacity: .8; }
.citation-label { margin-left: 8px; font-size: 12px; opacity: .75; }
</style>
