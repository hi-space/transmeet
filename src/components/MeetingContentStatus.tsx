import IndeterminateProgress from '@/components/ui/IndeterminateProgress'
import Icon from '@/components/ui/Icon'

interface Props {
  status: 'loading' | 'error'
  loadingMessage?: string
  onRetry: () => void
}

export default function MeetingContentStatus({
  status,
  loadingMessage = '대화 내용을 불러오는 중…',
  onRetry,
}: Props) {
  if (status === 'error') {
    return (
      <div className="ui-empty" role="alert">
        <div className="ui-empty-icon">
          <Icon name="refresh" className="h-6 w-6" />
        </div>
        <p className="text-sm font-medium text-ink">회의 내용을 불러오지 못했습니다</p>
        <p className="text-xs">잠시 후 다시 시도해 주세요</p>
        <button type="button" onClick={onRetry} className="ui-button ui-button-secondary mt-2">
          <Icon name="refresh" className="h-3.5 w-3.5" />
          다시 시도
        </button>
      </div>
    )
  }

  return (
    <div className="ui-empty" role="status">
      <div className="ui-empty-icon">
        <Icon name="message" className="h-6 w-6" />
      </div>
      <p className="text-sm font-medium text-ink">{loadingMessage}</p>
      <IndeterminateProgress label={loadingMessage} className="mt-2 w-48" />
    </div>
  )
}
