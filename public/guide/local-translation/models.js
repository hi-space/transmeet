/** iOS(iPhone/iPad/iPod) 및 iPadOS 13+ (Macintosh로 위장) 판별 */
export function isIOS() {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  if (/iPad|iPhone|iPod/.test(ua)) return true
  // iPadOS 13+ 는 UA를 Macintosh로 보고하므로 터치 지원 여부로 구분
  return ua.includes('Macintosh') && navigator.maxTouchPoints > 1
}

const compactGemma = isIOS()
const gemmaQuantization = compactGemma ? 'Q2_K' : 'Q4_K_M'

export const DEFAULT_DEVICE_MODEL = 'kanana'

export const generativeModels = {
  kanana: {
    name: '카카오 Kanana-2-o-1.3B',
    size: '946MB',
    url: 'https://huggingface.co/Xylolabs/kanana-2-o-1.3b-GGUF/resolve/71557c27059e0db7b428c73e48bef789c83fa71b/kanana-2-o-1.3b-Q4_K_M.gguf',
    terms: '/guide/local-translation/kanana/LICENSE.txt',
  },
  lfm2: {
    name: 'LFM2 한↔영',
    size: '731MB',
    url: 'https://huggingface.co/mradermacher/lfm2-1.2b-koen-mt-v6.4-merged-GGUF/resolve/13761f7ecb1653b4caf20c078c2b86396f889538/lfm2-1.2b-koen-mt-v6.4-merged.Q4_K_M.gguf',
    terms: 'https://huggingface.co/LiquidAI/LFM2-1.2B/blob/main/LICENSE',
  },
  translategemma: {
    name: 'Google TranslateGemma 4B',
    size: compactGemma ? '1.73GB' : '2.49GB',
    url: `https://huggingface.co/mradermacher/translategemma-4b-it-GGUF/resolve/d37868f759d2f817a43d28dd80cf9f982ffa62fd/translategemma-4b-it.${gemmaQuantization}.gguf`,
    terms: 'https://ai.google.dev/gemma/terms',
  },
}
