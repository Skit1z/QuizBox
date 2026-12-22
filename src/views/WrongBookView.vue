<script setup lang="ts">
import { computed, ref, onMounted, watch } from 'vue'
import { useRouter } from 'vue-router'
defineOptions({ name: 'WrongBookView' })
import { showConfirmDialog, showFailToast, showSuccessToast } from 'vant'
import { wrongBookRepo } from '@/db/wrongbook'
import { questionsRepo } from '@/db/questions'
import { useSubjectsStore } from '@/stores/subjects'
import ThemedSelect from '@/components/ThemedSelect.vue'
import type { SelectOption } from '@/components/ThemedSelect.vue'
import { QUESTION_TYPE_LABELS, type WrongItem, type Question } from '@/types'
import { useAdminGuard } from '@/composables/useAdminGuard'
import AdminDialog from '@/components/AdminDialog.vue'

const router = useRouter()
const subjectsStore = useSubjectsStore()
const { showAdminDialog, guardedAction, onAdminVerified } = useAdminGuard()
/** 渲染上限：防大错题量全量 DOM（每项含卡片与按钮）；可点「加载更多」逐批放开 */
const RENDER_BATCH = 100
const renderLimit = ref(RENDER_BATCH)
/** 加载序号：filter 快速切换时丢弃过期响应 */
let loadSeq = 0

const items = ref<(WrongItem & { question?: Question })[]>([])
const filter = ref<'pending' | 'all'>('pending')
const subjectFilter = ref('')
const selectedIds = ref<string[]>([])

const subjectOptions = computed<SelectOption[]>(() => [
  { value: '', label: '全部科目' },
  ...subjectsStore.list.map((s) => ({ value: s.id, label: s.name })),
])

const subjectNameMap = computed(() => new Map(subjectsStore.list.map((s) => [s.id, s.name])))

const filteredItems = computed(() => {
  if (!subjectFilter.value) return items.value
  return items.value.filter((item) => item.question?.subjectId === subjectFilter.value)
})

const visibleItems = computed(() => filteredItems.value.slice(0, renderLimit.value))

const selectedCount = computed(() => selectedIds.value.length)

async function load() {
  const seq = ++loadSeq
  // pending：仅到期需复习；all：所有未掌握（含未到期）
  const wrongs =
    filter.value === 'pending' ? await wrongBookRepo.listPending() : await wrongBookRepo.listAll()
  if (seq !== loadSeq) return
  const questions = await questionsRepo.findByIds(wrongs.map((w) => w.questionId))
  if (seq !== loadSeq) return
  const questionById = new Map(questions.map((question) => [question.id, question]))
  items.value = wrongs.map((wrong) => ({ ...wrong, question: questionById.get(wrong.questionId) }))
  renderLimit.value = RENDER_BATCH
  selectedIds.value = selectedIds.value.filter((id) =>
    items.value.some((item) => item.questionId === id),
  )
}

watch(filter, load)
watch(subjectFilter, () => {
  selectedIds.value = []
  renderLimit.value = RENDER_BATCH
})

function review(item: WrongItem & { question?: Question }) {
  if (!item.question) return
  // 把具体错题 id 传给自测页，针对性复习
  router.push({
    name: 'practice',
    query: { questionIds: item.questionId },
  })
}

function reviewAll() {
  // 复习当前全部待复习错题
  const ids = filteredItems.value.map((i) => i.questionId).filter(Boolean)
  if (!ids.length) return
  router.push({ name: 'practice', query: { questionIds: ids.join(',') } })
}

function toggleSelect(id: string) {
  const i = selectedIds.value.indexOf(id)
  if (i >= 0) selectedIds.value.splice(i, 1)
  else selectedIds.value.push(id)
}

function selectAllVisible() {
  selectedIds.value = filteredItems.value.map((item) => item.questionId)
}

function reviewSelected() {
  if (!selectedCount.value) {
    showFailToast('请先选择错题')
    return
  }
  router.push({ name: 'practice', query: { questionIds: selectedIds.value.join(',') } })
}

function subjectName(question?: Question) {
  if (!question) return '题目已删除'
  return subjectNameMap.value.get(question.subjectId) || '未命名科目'
}

async function markMastered(id: string) {
  await wrongBookRepo.setStatus(id, 'mastered')
  showSuccessToast('已标记掌握')
  await load()
}

async function clearAll() {
  try {
    await showConfirmDialog({ title: '清空', message: '确定把所有错题标记为已掌握？' })
  } catch {
    return
  }
  await wrongBookRepo.markAllMastered()
  showSuccessToast('已清空')
  await load()
}

/** 全部标记已掌握是批量破坏性操作，走管理员门（单条「已掌握」是学习进度，不设门） */
function clearAllGuarded() {
  guardedAction(() => void clearAll())
}

onMounted(async () => {
  await subjectsStore.load()
  await load()
})
</script>

<template>
  <div class="page">
    <div class="page-head page-head--row">
      <div
        class="page-head__left"
        role="button"
        tabindex="0"
        aria-label="返回"
        @click="router.back()"
        @keydown.enter="router.back()"
      >
        <van-icon name="arrow-left" size="20" />
        <h1 class="page-title page-title--sm">错题本</h1>
      </div>
    </div>

    <div class="filter-tabs">
      <button
        :class="['filter-tab', filter === 'pending' && 'filter-tab--active']"
        @click="filter = 'pending'"
      >
        待复习
      </button>
      <button
        :class="['filter-tab', filter === 'all' && 'filter-tab--active']"
        @click="filter = 'all'"
      >
        全部
      </button>
    </div>

    <div class="subject-filter">
      <ThemedSelect v-model="subjectFilter" :options="subjectOptions" placeholder="全部科目" />
    </div>

    <div v-if="items.length === 0" class="empty">
      <van-icon name="warning-o" size="40" color="var(--text-3)" />
      <p class="empty__title">还没有错题</p>
      <p class="empty__desc">做错的题会自动收录到这里</p>
    </div>

    <div v-else-if="filteredItems.length === 0" class="empty">
      <van-icon name="filter-o" size="40" color="var(--text-3)" />
      <p class="empty__title">当前科目没有错题</p>
      <p class="empty__desc">切换科目或查看全部错题</p>
    </div>

    <div v-else>
      <div class="batch-panel">
        <div class="batch-panel__meta">已选 {{ selectedCount }} / {{ filteredItems.length }}</div>
        <div class="batch-panel__actions">
          <van-button size="small" plain round @click="selectAllVisible">全选当前</van-button>
          <van-button size="small" type="primary" plain round icon="edit" @click="reviewSelected"
            >自测选中</van-button
          >
          <van-button size="small" type="primary" round plain icon="refresh" @click="reviewAll">
            复习当前（{{ filteredItems.length }}）
          </van-button>
        </div>
      </div>

      <div class="wrong-list">
        <div
          v-for="item in visibleItems"
          :key="item.id"
          class="wrong-card card"
          :class="{ 'wrong-card--selected': selectedIds.includes(item.questionId) }"
          @click="toggleSelect(item.questionId)"
        >
          <div class="wrong-card__body">
            <div class="wrong-card__meta">
              <span class="chip chip--danger">待复习</span>
              <van-tag plain>{{ subjectName(item.question) }}</van-tag>
              <van-tag v-if="item.question" plain>
                {{ QUESTION_TYPE_LABELS[item.question.type] }}
              </van-tag>
              <span class="wrong-card__reason">{{ item.reason || '' }}</span>
              <span class="wrong-card__count">复习 {{ item.reviewCount }} 次</span>
            </div>
            <div class="wrong-card__stem">
              {{ item.question?.stem?.slice(0, 60) || '(题目已删除)' }}
            </div>
            <div class="wrong-card__actions">
              <van-button size="small" type="primary" plain round @click.stop="review(item)"
                >复习</van-button
              >
              <van-button
                size="small"
                type="success"
                plain
                round
                @click.stop="markMastered(item.id)"
                >已掌握</van-button
              >
            </div>
          </div>
        </div>
      </div>

      <van-button
        v-if="visibleItems.length < filteredItems.length"
        block
        plain
        size="small"
        style="margin-top: var(--sp-3)"
        @click="renderLimit += RENDER_BATCH"
      >
        加载更多（{{ visibleItems.length }} / {{ filteredItems.length }}）
      </van-button>
      <van-button
        v-if="items.length"
        block
        plain
        size="small"
        style="margin-top: var(--sp-4); color: var(--text-3)"
        @click="clearAllGuarded"
      >
        全部标记已掌握
      </van-button>
    </div>
    <AdminDialog v-model:show="showAdminDialog" @verified="onAdminVerified" />
  </div>
</template>

<style scoped>
.page-head--row {
  display: flex;
  align-items: center;
}
.page-head__left {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  cursor: pointer;
}
.page-title--sm {
  font-size: 18px;
  margin: 0;
}
.filter-tabs {
  display: flex;
  gap: var(--sp-2);
  margin-bottom: var(--sp-4);
}
.subject-filter {
  margin-bottom: var(--sp-4);
}
.batch-panel {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sp-3);
  padding: var(--sp-3) var(--sp-4);
  margin-bottom: var(--sp-4);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface);
}
.batch-panel__meta {
  flex-shrink: 0;
  font-size: 13px;
  color: var(--text-2);
}
.batch-panel__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--sp-2);
}
.filter-tab {
  padding: 6px var(--sp-4);
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--text-2);
  font-size: 13px;
  border-radius: var(--r-full);
  cursor: pointer;
  transition: all 0.15s;
}
.filter-tab--active {
  background: var(--brand-soft);
  border-color: var(--brand);
  color: var(--brand);
  font-weight: 600;
}
.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: var(--sp-8) var(--sp-4);
  text-align: center;
  gap: var(--sp-2);
}
.empty__title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
  margin: var(--sp-3) 0 0;
}
.empty__desc {
  font-size: 13px;
  color: var(--text-3);
  margin: 0;
}
.wrong-list {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
}
.wrong-card {
  padding: var(--sp-4) var(--sp-5);
  cursor: pointer;
  border: 1px solid var(--border);
  transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
}
.wrong-card:hover {
  border-color: var(--border-strong);
}
.wrong-card__body {
  min-width: 0;
}
.wrong-card__meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--text-3);
  margin-bottom: var(--sp-2);
}
.chip--danger {
  background: rgba(var(--danger-rgb), 0.1);
  color: var(--danger);
}
.wrong-card__reason {
  color: var(--danger);
}
.wrong-card__count {
  margin-left: auto;
}
.wrong-card__stem {
  font-size: 14px;
  line-height: 1.6;
  color: var(--text);
  margin-bottom: var(--sp-3);
}
.wrong-card__actions {
  display: flex;
  gap: var(--sp-2);
}
</style>
