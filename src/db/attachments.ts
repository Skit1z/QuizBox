import { db } from '@/db'
import type { Attachment } from '@/types'

/** 附件仓储（AttachmentImage 原直连 db，补上仓储层与其他表保持一致） */
export const attachmentsRepo = {
  async get(hash: string): Promise<Attachment | undefined> {
    return db.attachments.get(hash)
  },
  async put(attachment: Attachment): Promise<void> {
    await db.attachments.put(attachment)
  },
}
