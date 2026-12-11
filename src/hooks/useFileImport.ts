'use client'

import { useCallback, useRef, useState } from 'react'
import type {
  ImportMessageServerMessage,
  ImportPhase,
  ImportStatusServerMessage,
  ImportUploadUrlServerMessage,
} from '@/lib/websocket'

/** 화면에 보여 줄 가져오기 한 건의 진행 상태 */
export interface FileImportState {
  importId: string
  meetingId: string
  fileName: string
  kind?: 'text' | 'audio'
  phase: ImportPhase
  done?: number
  total?: number
  message?: string
}

export const IMPORT_ACCEPT =
  '.txt,.md,.srt,.vtt,.mp3,.m4a,.mp4,.wav,.flac,.ogg,.webm,.amr,text/plain,audio/*'

type ImportServerMessage =
  | ImportUploadUrlServerMessage
  | ImportStatusServerMessage
  | ImportMessageServerMessage

interface Options {
  /** WS 로 액션을 보낸다. 연결이 없으면 false */
  send: (payload: Record<string, unknown>) => boolean
  /** startImport 에 실을 언어·번역 설정 (업로드가 끝난 시점의 값) */
  languageSettings: () => { sourceLang: string; translationTarget: string; modelId: string }
  /** 백엔드가 저장한 발화 한 건 — 해당 회의 대화에 붙인다 */
  onImportedMessage: (meetingId: string, message: ImportMessageServerMessage['message']) => void
}

/**
 * 파일 가져오기: importUploadUrl → (서명 URL 로 S3 PUT) → startImport → import_status·import_message.
 * 백엔드가 같은 사용자의 모든 연결로 진행을 보내므로, WS 가 다시 붙어도 상태가 이어진다.
 */
export function useFileImport({ send, languageSettings, onImportedMessage }: Options) {
  const [imports, setImports] = useState<Record<string, FileImportState>>({})
  const filesRef = useRef(new Map<string, File>())
  const settingsRef = useRef(languageSettings)
  settingsRef.current = languageSettings
  const onMessageRef = useRef(onImportedMessage)
  onMessageRef.current = onImportedMessage

  const update = useCallback((importId: string, patch: Partial<FileImportState>) => {
    setImports((prev) => {
      const current = prev[importId]
      if (!current && !patch.meetingId) return prev
      return { ...prev, [importId]: { ...(current as FileImportState), ...patch, importId } }
    })
  }, [])

  const startFileImport = useCallback(
    (meetingId: string, file: File): boolean => {
      const importId = crypto.randomUUID().replace(/-/g, '')
      const sent = send({
        action: 'importUploadUrl',
        importId,
        meetingId,
        fileName: file.name,
        size: file.size,
      })
      if (!sent) return false
      filesRef.current.set(importId, file)
      update(importId, { meetingId, fileName: file.name, phase: 'uploading' })
      return true
    },
    [send, update]
  )

  const dismissImport = useCallback((importId: string) => {
    setImports((prev) => {
      const { [importId]: _removed, ...rest } = prev
      return rest
    })
  }, [])

  /** 가져오기 이벤트면 처리하고 true. handleWsMessage 앞단에서 부른다. */
  const handleImportEvent = useCallback(
    (msg: { type: string }): boolean => {
      if (
        msg.type !== 'import_upload_url' &&
        msg.type !== 'import_status' &&
        msg.type !== 'import_message'
      )
        return false
      const event = msg as ImportServerMessage
      if (event.type === 'import_message') {
        onMessageRef.current(event.meetingId, event.message)
        return true
      }
      if (event.type === 'import_status') {
        if (!event.importId) return true
        update(event.importId, {
          phase: event.phase,
          ...(event.meetingId && { meetingId: event.meetingId }),
          ...(event.fileName && { fileName: event.fileName }),
          ...(event.kind && { kind: event.kind }),
          ...(event.done !== undefined && { done: event.done }),
          ...(event.total !== undefined && { total: event.total }),
          ...(event.message && { message: event.message }),
        })
        if (event.phase === 'error' || event.phase === 'done')
          filesRef.current.delete(event.importId)
        return true
      }
      // import_upload_url: 브라우저가 S3 로 직접 올린 뒤 처리를 시작시킨다
      const file = filesRef.current.get(event.importId)
      if (!file) return true
      update(event.importId, { kind: event.kind })
      void (async () => {
        try {
          const response = await fetch(event.uploadUrl, {
            method: 'PUT',
            headers: { 'Content-Type': event.contentType },
            body: file,
          })
          if (!response.ok) throw new Error(`upload ${response.status}`)
        } catch {
          filesRef.current.delete(event.importId)
          update(event.importId, {
            phase: 'error',
            message: '파일을 올리지 못했습니다. 다시 시도해 주세요.',
          })
          return
        }
        filesRef.current.delete(event.importId)
        const sent = send({
          action: 'startImport',
          importId: event.importId,
          ...settingsRef.current(),
        })
        if (!sent)
          update(event.importId, {
            phase: 'error',
            message: '서버 연결이 끊겨 처리를 시작하지 못했습니다. 다시 올려 주세요.',
          })
      })()
      return true
    },
    [send, update]
  )

  return { imports, startFileImport, dismissImport, handleImportEvent }
}
