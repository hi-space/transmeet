import { createHash } from 'node:crypto'
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { changeRules, type TagRename, type TagRules } from '../../../src/lib/tagRules'

interface Stored {
  rules: TagRules
  version: number
}

async function read(db: DynamoDBDocumentClient, userId: string): Promise<Stored> {
  const { Item } = await db.send(
    new GetCommand({
      TableName: process.env.TAG_RULES_TABLE,
      Key: { userId },
      ConsistentRead: true,
    })
  )
  return { rules: Item?.rules ?? {}, version: Item?.version ?? 0 }
}

export const loadTagRules = async (db: DynamoDBDocumentClient, userId: string) =>
  (await read(db, userId)).rules

// Browsers refetch documents when this changes, because every meeting's tags may.
export const rulesStamp = (rules: TagRules) =>
  Object.keys(rules).length
    ? '.' +
      createHash('sha256')
        .update(JSON.stringify(Object.entries(rules).sort()))
        .digest('hex')
        .slice(0, 8)
    : ''

export async function saveTagRules(
  db: DynamoDBDocumentClient,
  userId: string,
  changes: TagRename[]
) {
  for (let attempt = 0; ; attempt++) {
    const { rules, version } = await read(db, userId)
    try {
      await db.send(
        new PutCommand({
          TableName: process.env.TAG_RULES_TABLE,
          Item: {
            userId,
            rules: changeRules(rules, changes),
            version: version + 1,
            updatedAt: new Date().toISOString(),
          },
          ConditionExpression: 'attribute_not_exists(userId) OR version = :version',
          ExpressionAttributeValues: { ':version': version },
        })
      )
      return
    } catch (err) {
      if ((err as Error).name !== 'ConditionalCheckFailedException' || attempt >= 3) throw err
    }
  }
}
