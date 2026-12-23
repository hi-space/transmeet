import type { Message } from '@/types/meeting'

/** 늦게 도착한 발화를 말한 시각 자리에 넣는다. 시각이 같거나 더 늦은 것이 없으면 맨 뒤에 붙는다. */
export function insertByTime(messages: Message[], message: Message): Message[] {
  const time = Date.parse(message.timestamp)
  const index = Number.isFinite(time)
    ? messages.findIndex((item) => Date.parse(item.timestamp) > time)
    : -1
  if (index < 0) return [...messages, message]
  return [...messages.slice(0, index), message, ...messages.slice(index)]
}
