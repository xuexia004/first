import test from 'node:test'
import assert from 'node:assert/strict'
import { runPi, type Task } from '../src/pi.ts'

const tool: Task = {
  name: 'inspect_issue',
  label: '核对',
  description: '读取当前 Issue',
  run: async () => '没有指派',
}
const options = {
  text: '帮我核对',
  history: [],
  tools: [tool],
  plan: [tool.name],
  signal: new AbortController().signal,
  onTrace: () => {},
}

test('Pi executes guided tools in order and exposes tool lifecycle', async () => {
  const events: string[] = []
  const result = await runPi({
    ...options,
    tools: [tool, { ...tool, name: 'draft', run: async () => '生成草稿' }],
    plan: ['inspect_issue', 'draft'],
    onTrace: (t) => events.push(t.at(-1)!.state),
  })
  assert.equal(result, '没有指派\n\n生成草稿')
  assert.deepEqual(events, ['running', 'done', 'running', 'done'])
})
test('local planner receives results and can only choose unused tools', async () => {
  let count = 0
  const result = await runPi({
    ...options,
    decide: async (history, available) => {
      if (!count++) {
        assert.equal(available[0].name, tool.name)
        return { tool: tool.name, text: '' }
      }
      assert.equal(available.length, 0)
      assert.match(history.at(-1)!.content, /没有指派/)
      return { tool: '', text: '可进一步调查' }
    },
  })
  assert.equal(result, '可进一步调查')
  for (const action of [tool.name, 'publish'])
    await assert.rejects(runPi({ ...options, decide: async () => ({ tool: action, text: '' }) }), /范围/)
})
test('a failed tool stops the plan and an aborted run cannot start', async () => {
  await assert.rejects(
    runPi({
      ...options,
      tools: [
        {
          ...tool,
          run: async () => {
            throw Error('未获取数据')
          },
        },
      ],
    }),
    /未获取数据/,
  )
  await assert.rejects(runPi({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' })
})
test('Pi follows a model patch proposal with a diff check before it may finish', async () => {
  const events: string[] = []
  const tools = ['suggest_patch', 'check_patch'].map((name) => ({
    ...tool,
    name,
    run: async () => {
      events.push(name)
      return name
    },
  }))
  const decision = async () =>
    events.length ? { tool: '', text: 'success' } : { tool: 'suggest_patch', text: '' }
  await runPi({ ...options, tools, decide: decision })
  assert.deepEqual(events, ['suggest_patch', 'check_patch'])
})
