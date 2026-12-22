import { ref } from 'vue'
import { useAdminStore } from '@/stores/admin'

/**
 * 受保护操作守卫（原在 DocsView/LibraryView/SubjectDetailView 三处逐字拷贝，收敛到一处）。
 * 未验证管理员时暂存动作并弹出 AdminDialog，验证通过后执行。
 */
export function useAdminGuard() {
  const adminStore = useAdminStore()
  const showAdminDialog = ref(false)
  const pendingAction = ref<(() => void) | null>(null)

  function guardedAction(action: () => void) {
    if (adminStore.canOperate()) {
      action()
    } else {
      pendingAction.value = action
      showAdminDialog.value = true
    }
  }

  function onAdminVerified() {
    if (pendingAction.value) {
      const action = pendingAction.value
      pendingAction.value = null
      action()
    }
  }

  return { adminStore, showAdminDialog, guardedAction, onAdminVerified }
}
