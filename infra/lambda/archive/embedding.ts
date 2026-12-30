import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime'
import { EMBEDDING_MODEL, VECTOR_DIMENSIONS } from './vectorConfig'

// Indexing a whole archive exceeds the per-minute token quota, so wait it out instead of failing.
// One byte per dimension keeps a meeting's vector small enough for the browser's saved list.
export function packVector(vector: number[]) {
  const peak = Math.max(...vector.map(Math.abs)) || 1
  return Buffer.from(Int8Array.from(vector, (v) => Math.round((v / peak) * 127))).toString('base64')
}

const client = new BedrockRuntimeClient({ maxAttempts: 8, retryMode: 'adaptive' })
export async function embed(
  texts: string[],
  inputType: 'search_query' | 'search_document',
  signal?: AbortSignal
): Promise<number[][]> {
  const response = await client.send(
    new InvokeModelCommand({
      modelId: EMBEDDING_MODEL,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify({
        texts,
        input_type: inputType,
        output_dimension: VECTOR_DIMENSIONS,
        embedding_types: ['float'],
      }),
    }),
    { abortSignal: signal }
  )
  const vectors = JSON.parse(new TextDecoder().decode(response.body)).embeddings?.float
  if (
    !Array.isArray(vectors) ||
    vectors.length !== texts.length ||
    vectors.some(
      (v) => !Array.isArray(v) || v.length !== VECTOR_DIMENSIONS || !v.every(Number.isFinite)
    )
  ) {
    throw new Error('Invalid embedding response')
  }
  return vectors
}
