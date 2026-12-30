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
test('a source-only request returns the evidence without a second planning turn', async () => {
  let calls = 0
  for (const text of ['定位关键词', '演练定位相关源码']) {
    const evidence = await runPi({ ...options, text, tools: [{ ...tool, name: 'find_source' }, { ...tool, name: 'suggest_patch' }],
      decide: async () => { calls++; return { tool: 'find_source', text: '' } } })
    assert.equal(evidence, '没有指派')
  }
  assert.equal(calls, 2)
})
test('a repair rehearsal plans through lookup, then checks exactly once without another model call', async () => {
  const sequence = ['inspect_issue', 'find_source', 'suggest_patch', 'check_patch']
  for (const text of ['演练修复与验证', '全流程演练修复与验证']) {
    const executed: string[] = []
    let calls = 0
    const answer = await runPi({
      ...options, text, plan: [],
      tools: sequence.map(name => ({ ...tool, name, run: async () => { executed.push(name); return name } })),
      decide: async (_, available) => {
        assert.deepEqual(available.map(t => t.name), sequence.slice(calls))
        return { tool: sequence[calls++], text: '' }
      },
    })
    assert.equal(calls, 3)
    assert.deepEqual(executed, sequence)
    assert.equal(answer, sequence.join('\n\n'))
  }
})
test('the model cannot plan a fifth general-purpose tool call', async () => {
  const executed: string[] = []
  const tools = ['a', 'b', 'c', 'd', 'e'].map(name => ({
    ...tool, name, run: async () => { executed.push(name); return name },
  }))
  await runPi({ ...options, tools, decide: async (_, remaining) => ({ tool: remaining[0].name, text: '' }) })
  assert.deepEqual(executed, ['a', 'b', 'c', 'd'])
})
test('malformed final JSON retries only the explanation, never the completed tool', async () => {
  let calls = 0, executed = 0
  const answer = await runPi({ ...options, tools: [{ ...tool, run: async () => { executed++; return '记录' } }],
    decide: async (_, offered) => {
      if (++calls === 1) return { tool: tool.name, text: '' }
      if (calls === 2) throw Error('模型没有返回完整的 JSON 答复')
      assert.deepEqual(offered, [])
      return { tool: '', text: '结果' }
    } })
  assert.equal(answer, '结果')
  assert.equal(executed, 1)
})

test('a failed model summary preserves prior evidence but never continues planning', async () => {
  let calls = 0, incomplete = false
  const answer = await runPi({
    ...options,
    onIncomplete: () => { incomplete = true },
    decide: async () => {
      if (calls++) throw Error('模型答复不完整')
      return { tool: tool.name, text: '' }
    },
  })
  assert.equal(calls, 2)
  assert.equal(incomplete, true)
  assert.match(answer, /没有指派/)
  assert.match(answer, /模型答复不完整/)
  await assert.rejects(runPi({ ...options, decide: async () => { throw Error('模型不可用') } }), /模型不可用/)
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
  const decision = async () => {
    if (events.length) throw Error('unexpected API call after a checked preview')
    return { tool: 'suggest_patch', text: '' }
  }
  const answer = await runPi({ ...options, tools, decide: decision })
  assert.match(answer, /check_patch/)
  assert.deepEqual(events, ['suggest_patch', 'check_patch'])
})
