export type UploadedBlob = {
  telegramChatId: string
  telegramMessageId: number
  telegramFileId: string
  telegramFileUniqueId: string
}

export interface BlobStore {
  upload(data: Uint8Array, filename: string): Promise<UploadedBlob>
  download(fileId: string, range?: { start: number; end: number }): Promise<Uint8Array>
  delete(chatId: string, messageId: number): Promise<void>
}
