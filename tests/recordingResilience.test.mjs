import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { loadTypeScript } from './helpers/loadTypeScript.mjs'

const { AudioBacklog, MAX_HELD_MS, chunkDurationMs } = loadTypeScript('src/lib/audioBacklog.ts')
const { insertByTime } = loadTypeScript('src/lib/messageOrder.ts')
const wav = (seconds) => Buffer.alloc(44 + seconds * 32000).toString('base64')

test('unconfirmed chunks are sent again after the connection is lost, confirmed ones are not', () => {
  const backlog = new AudioBacklog('stream')
  for (let i = 0; i < 3; i++) backlog.sent(backlog.create('m1', wav(1), {}, 10_000 + i * 1000))
  backlog.confirm(0)
  backlog.connectionLost()
  backlog.hold(backlog.create('m1', wav(1), {}, 13_000))
  assert.deepEqual(
    backlog.take(10).map((chunk) => chunk.seq),
    [1, 2, 3]
  )
  assert.equal(backlog.take(10).length, 0) // 응답을 기다리는 조각은 다시 보내지 않는다
  backlog.release(2)
  assert.deepEqual(
    backlog.take(10).map((chunk) => chunk.seq),
    [2]
  )
})

test('chunks stay until acknowledged and are resent on the next connection', () => {
  const backlog = new AudioBacklog('stream')
  backlog.hold(backlog.create('m1', wav(1), {}, 1000))
  backlog.hold(backlog.create('m2', wav(1), {}, 2000))
  backlog.take(10)
  assert.equal(backlog.ack(0), 'm1')
  backlog.connectionLost()
  assert.deepEqual(
    backlog.take(10).map((chunk) => chunk.seq),
    [1]
  )
  assert.equal(backlog.ack(99), null)
  assert.equal(backlog.ack(1), 'm2')
  assert.equal(backlog.heldMs, 0)
})

test('capture time is when the chunk began, and storage is bounded', () => {
  const audio = wav(2)
  assert.ok(Math.abs(chunkDurationMs(audio) - 2000) < 1)
  const backlog = new AudioBacklog('stream')
  assert.ok(Math.abs(backlog.create('m1', audio, {}, 10_000).capturedAt - 8000) < 1)
  const minute = wav(60)
  for (let i = 0; i < MAX_HELD_MS / 60_000 + 1; i++)
    backlog.hold(backlog.create('m1', minute, {}, 0))
  assert.equal(backlog.overflowed, true)
  assert.ok(backlog.heldMs <= MAX_HELD_MS)
})

test('recovered speech is inserted where it was said', () => {
  const at = (id, second) => ({ id, timestamp: `2026-01-01T00:00:0${second}Z` })
  const list = [at('a', 1), at('c', 5)]
  assert.deepEqual(
    insertByTime(list, at('b', 3)).map((m) => m.id),
    ['a', 'b', 'c']
  )
  assert.deepEqual(
    insertByTime(list, at('d', 9)).map((m) => m.id),
    ['a', 'c', 'd']
  )
})

test('coming back online does not reload the page during a recording', () => {
  assert.match(
    readFileSync(new URL('../next.config.mjs', import.meta.url), 'utf8'),
    /reloadOnOnline: false/
  )
})

function emailHandler(production) {
  const calls = []
  class Command {
    constructor(input) {
      this.input = input
    }
  }
  class GetAccountCommand extends Command {}
  class GetEmailIdentityCommand extends Command {}
  class CreateEmailIdentityCommand extends Command {}
  class DeleteEmailIdentityCommand extends Command {}
  const { handler } = loadTypeScript('infra/lambda/email/index.ts', {
    '@aws-sdk/client-sesv2': {
      GetAccountCommand,
      GetEmailIdentityCommand,
      CreateEmailIdentityCommand,
      DeleteEmailIdentityCommand,
      NotFoundException: class extends Error {},
      SESv2Client: class {
        async send(command) {
          calls.push(command.constructor.name)
          return command instanceof GetAccountCommand
            ? { ProductionAccessEnabled: production, SendQuota: { Max24HourSend: 200 } }
            : { VerifiedForSendingStatus: false }
        }
      },
    },
  })
  const event = {
    httpMethod: 'GET',
    requestContext: { authorizer: { claims: { email: 'a@example.com', email_verified: 'true' } } },
  }
  return { calls, run: async () => JSON.parse((await handler(event)).body) }
}

test('the email API reports the SES sandbox and skips verification outside it', async () => {
  const sandbox = emailHandler(false)
  assert.deepEqual(await sandbox.run(), {
    email: 'a@example.com',
    status: 'pending',
    sandbox: true,
    dailyLimit: 200,
  })
  const production = emailHandler(true)
  assert.equal((await production.run()).status, 'verified')
  assert.deepEqual(production.calls, ['GetAccountCommand'])
})
