import { createHash } from 'node:crypto'
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { groupKey } from '../../../src/lib/meetingTitle'
import { changeRules, type TagRename, type TagRules } from '../../../src/lib/tagRules'

export interface StoredRules {
  rules: TagRules
  version: number
  // Names the owner chose. Automatic tidying may merge into them but never away from them.
  pinned: string[]
  tidyStartedAt?: number
  // One-off tags left after the last automatic tidy
  tidyLeft?: number
}

const TIDY_MIN_ONE_OFFS = 12
const TIDY_GROWTH = 6
const TIDY_COOLDOWN_MS = 10 * 60_000

export async function readTagRules(
  db: DynamoDBDocumentClient,
  userId: string
): Promise<StoredRules> {
  const { Item } = await db.send(
    new GetCommand({
      TableName: process.env.TAG_RULES_TABLE,
      Key: { userId },
      ConsistentRead: true,
    })
  )
  return { rules: {}, version: 0, pinned: [], ...Item }
}

export const loadTagRules = async (db: DynamoDBDocumentClient, userId: string) =>
  (await readTagRules(db, userId)).rules

const write = (db: DynamoDBDocumentClient, userId: string, stored: StoredRules) =>
  db.send(
    new PutCommand({
      TableName: process.env.TAG_RULES_TABLE,
      Item: {
        ...stored,
        userId,
        version: stored.version + 1,
        updatedAt: new Date().toISOString(),
      },
      ConditionExpression: 'attribute_not_exists(userId) OR version = :version',
      ExpressionAttributeValues: { ':version': stored.version },
    })
  )

const isConflict = (err: unknown) => (err as Error).name === 'ConditionalCheckFailedException'

/** Whether scattered tags have piled up. At most one worker gets to tidy at a time. */
export async function claimTidy(
  db: DynamoDBDocumentClient,
  userId: string,
  stored: StoredRules,
  oneOffs: number
) {
  if (oneOffs < TIDY_MIN_ONE_OFFS || oneOffs < (stored.tidyLeft ?? 0) + TIDY_GROWTH) return false
  if (Date.now() - (stored.tidyStartedAt ?? 0) < TIDY_COOLDOWN_MS) return false
  try {
    await write(db, userId, { ...stored, tidyStartedAt: Date.now() })
    return true
  } catch (err) {
    if (isConflict(err)) return false
    throw err
  }
}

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
  changes: TagRename[],
  tidyLeft?: number
) {
  const automatic = tidyLeft !== undefined
  for (let attempt = 0; ; attempt++) {
    const stored = await readTagRules(db, userId)
    // The owner may have named a tag while the plan was being made.
    const pinned = new Set(stored.pinned)
    const allowed = automatic ? changes.filter((c) => !pinned.has(groupKey(c.from))) : changes
    if (!automatic) for (const { to } of changes) if (to) pinned.add(groupKey(to))
    const rules = changeRules(stored.rules, allowed)
    try {
      await write(db, userId, {
        ...stored,
        rules,
        pinned: Array.from(pinned),
        ...(automatic && { tidyLeft }),
      })
      return rules
    } catch (err) {
      if (!isConflict(err) || attempt >= 3) throw err
    }
  }
}
