import { onBeforeUnmount, onMounted, ref } from 'vue'

/** 桌面端布局断点监听（原在 App/SettingsView/QuizRunner 三处各自监听 resize，收敛到一处） */
export function useIsDesktop(breakpoint = 768) {
  const isDesktop = ref(typeof window !== 'undefined' && window.innerWidth >= breakpoint)
  function updateLayout() {
    isDesktop.value = window.innerWidth >= breakpoint
  }
  onMounted(() => window.addEventListener('resize', updateLayout))
  onBeforeUnmount(() => window.removeEventListener('resize', updateLayout))
  return isDesktop
}
