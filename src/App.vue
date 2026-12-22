<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { showToast } from 'vant'
import { useIsDesktop } from '@/composables/useIsDesktop'

const route = useRoute()
const router = useRouter()

/**
 * 路由切换时的 key，用于强制过渡；tab 页走 keep-alive，不在此列。
 * 必须含完整 fullPath（含 doc id / query）：只拼 name+subjectId 时，
 * /docs/1 → /docs/2、practice 不同 query 间前进后退不会重建组件，显示旧内容。
 */
const routeKey = computed(() => String(route.fullPath))

/** 需要缓存的页面（tab 主页 + 题库列表），切回时保留滚动与状态 */
const cachedViews = ['HomeView', 'LibraryView']

const isDesktop = useIsDesktop()
onMounted(() => {
  // 关 tab / 切后台时 flush 待触发的防抖同步，避免 2 分钟窗口内的编辑丢失。
  // visibilitychange→hidden 在页面仍存活时触发，比 pagehide 更能等到动态 import 完成。
  window.addEventListener('pagehide', flushPendingSync)
  document.addEventListener('visibilitychange', onVisibilityChange)
})
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', flushPendingSync)
  document.removeEventListener('visibilitychange', onVisibilityChange)
})

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') void flushPendingSync()
}

const navItems = [
  { name: 'home', label: '首页', icon: 'wap-home-o' },
  { name: 'library', label: '题库', icon: 'bookmark-o' },
  { name: 'docs', label: '资料', icon: 'description-o' },
  { name: 'settings', label: '设置', icon: 'setting-o' },
]

const activeName = computed(() => route.name as string)

/** 关 tab 时 flush 待触发的防抖同步（数据已落本地 IndexedDB，只是同步没发起） */
async function flushPendingSync() {
  try {
    const { autoSync } = await import('@/services/sync')
    autoSync.flush()
  } catch {
    // 同步模块加载失败不阻塞关闭
  }
}
const showTabbar = computed(() => !!route.meta.tabbar)
const mobileMainClass = computed(() => [
  'app-main-mobile',
  activeName.value === 'home' && 'app-main-mobile--home',
])

function go(name: string) {
  router.push({ name })
}

// 移动端底部 tabbar active 索引
const activeTab = computed(() => {
  const idx = navItems.findIndex((i) => i.name === route.name)
  return idx >= 0 ? idx : 0
})
function onTabChange(idx: number | string) {
  const item = navItems[Number(idx)]
  if (item) go(item.name)
}

onMounted(async () => {
  // 预热：触发数据库可用性
  try {
    const { db } = await import('@/db')
    await db.open()
  } catch {
    showToast('数据库初始化失败')
  }
  // 一次性加载设置并应用主题。同步是可选能力，不阻塞手机端本地使用。
  try {
    const { useSettingsStore } = await import('@/stores/settings')
    const settings = useSettingsStore()
    await settings.load()
    settings.applyAll()
  } catch {
    // ignore
  }
  // 启动时尝试同步（若已启用）
  try {
    const { useSyncStore } = await import('@/stores/sync')
    useSyncStore().init()
  } catch {
    // 同步失败不阻塞使用
  }
})
</script>

<template>
  <div :class="isDesktop ? 'app-shell app-shell--desktop' : 'app-shell app-shell--mobile'">
    <!-- 桌面端左侧导航 -->
    <aside v-if="isDesktop" class="app-sidebar">
      <button type="button" class="app-sidebar__brand" @click="go('home')">
        <span class="app-sidebar__brand-icon">
          <img src="/favicon.svg" alt="" />
        </span>
        <span>QuizBox</span>
      </button>
      <button
        v-for="item in navItems"
        :key="item.name"
        type="button"
        :class="['app-sidebar__item', activeName === item.name && 'app-sidebar__item--active']"
        @click="go(item.name)"
      >
        <van-icon :name="item.icon" size="20" />
        <span>{{ item.label }}</span>
      </button>
    </aside>

    <!-- 主内容区 -->
    <main :class="isDesktop ? 'app-content' : mobileMainClass">
      <router-view v-slot="{ Component }">
        <transition name="page-fade" mode="out-in">
          <keep-alive :include="cachedViews">
            <component :is="Component" :key="routeKey" />
          </keep-alive>
        </transition>
      </router-view>
    </main>

    <!-- 移动端底部 tabbar -->
    <van-tabbar
      v-if="!isDesktop && showTabbar"
      :model-value="activeTab"
      @change="onTabChange"
      placeholder
    >
      <van-tabbar-item v-for="item in navItems" :key="item.name" :icon="item.icon">
        {{ item.label }}
      </van-tabbar-item>
    </van-tabbar>
  </div>
</template>

<style scoped>
/* 侧栏导航改用 button 语义后重置默认按钮样式 */
.app-sidebar__brand,
.app-sidebar__item {
  background: none;
  border: none;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.app-main-mobile {
  min-height: calc(100vh - 50px);
  overscroll-behavior-y: none;
}
.app-main-mobile--home {
  overscroll-behavior-y: contain;
}
</style>
