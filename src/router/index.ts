import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'

const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/home' },
  {
    path: '/home',
    name: 'home',
    component: () => import('@/views/HomeView.vue'),
    meta: { title: '首页', tabbar: true },
  },
  {
    path: '/library',
    name: 'library',
    component: () => import('@/views/LibraryView.vue'),
    meta: { title: '题库', tabbar: true },
  },
  {
    path: '/library/:subjectId',
    name: 'subject-detail',
    component: () => import('@/views/SubjectDetailView.vue'),
    meta: { title: '题目列表' },
  },
  {
    path: '/wrong',
    name: 'wrong',
    component: () => import('@/views/WrongBookView.vue'),
    meta: { title: '错题本' },
  },
  {
    path: '/docs',
    name: 'docs',
    component: () => import('@/views/DocsView.vue'),
    meta: { title: '资料', tabbar: true },
  },
  {
    path: '/docs/:id',
    name: 'doc-reader',
    component: () => import('@/views/DocReaderView.vue'),
    meta: { title: '阅读' },
  },
  {
    path: '/settings',
    name: 'settings',
    component: () => import('@/views/SettingsView.vue'),
    meta: { title: '设置', tabbar: true },
  },
  {
    path: '/practice',
    name: 'practice',
    component: () => import('@/views/PracticeView.vue'),
    meta: { title: '自测模式' },
  },
  {
    path: '/my-practice',
    name: 'my-practice',
    component: () => import('@/views/MyPracticeView.vue'),
    meta: { title: '我的自测' },
  },
  {
    path: '/exam',
    name: 'exam',
    component: () => import('@/views/ExamView.vue'),
    meta: { title: '考试模式' },
  },
  {
    path: '/import',
    name: 'import',
    component: () => import('@/views/ImportView.vue'),
    meta: { title: '导入题库' },
  },
  // 未知路径兜底回首页（此前渲染空白页且 tabbar 隐藏，用户无出口）
  { path: '/:pathMatch(.*)*', redirect: '/home' },
]

const router = createRouter({
  history: createWebHistory(),
  routes,
  // 前进/后退恢复滚动位置，新页面回顶部（此前返回列表总是回到顶部，
  // 与 keep-alive 只保组件状态不保 window 滚动的实际行为一致起来）
  scrollBehavior: (_to, _from, savedPosition) => savedPosition || { top: 0 },
})

router.afterEach((to) => {
  const title = (to.meta.title as string) || '题盒 · QuizBox'
  document.title = title
})

export default router
