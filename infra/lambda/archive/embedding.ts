import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime'
import { EMBEDDING_MODEL, VECTOR_DIMENSIONS } from './vectorConfig'

// Indexing a whole archive exceeds the per-minute token quota, so wait it out instead of failing.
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
