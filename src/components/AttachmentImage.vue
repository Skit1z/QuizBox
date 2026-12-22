<script setup lang="ts">
import { ref, watch, onMounted, onBeforeUnmount } from 'vue'
import { attachmentsRepo } from '@/db/attachments'

const props = defineProps<{
  hash: string
}>()

const emit = defineEmits<{ preview: [url: string] }>()

const url = ref<string | null>(null)
const loading = ref(true)
/** 加载序号：hash 快速变化时丢弃过期响应，防止旧图覆盖新图、objectURL 引用丢失泄漏 */
let loadSeq = 0

function release() {
  if (url.value) {
    URL.revokeObjectURL(url.value)
    url.value = null
  }
}

async function load() {
  const seq = ++loadSeq
  loading.value = true
  try {
    // 附件仅从本地 IndexedDB 读取（WebDAV 远端拉取已随 WebDAV 同步一并移除）
    const att = await attachmentsRepo.get(props.hash)
    if (seq !== loadSeq) return
    release()
    url.value = att?.blob ? URL.createObjectURL(att.blob) : null
  } catch {
    if (seq === loadSeq) url.value = null
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

onMounted(load)
watch(() => props.hash, load)
onBeforeUnmount(() => {
  loadSeq++
  release()
})
</script>

<template>
  <div class="att-img">
    <van-loading v-if="loading" size="20" />
    <img v-else-if="url" :src="url" loading="lazy" @click="emit('preview', url)" />
    <van-icon v-else name="photo-fail" color="var(--border-strong)" size="32" />
  </div>
</template>

<style scoped>
.att-img {
  margin: var(--sp-2) 0;
  min-height: 40px;
  display: flex;
  justify-content: center;
}
.att-img img {
  max-width: 100%;
  border-radius: var(--r-md);
  cursor: pointer;
}
</style>
