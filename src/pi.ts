// One bounded Pi run per user request. Tool arguments are captured from the active
// workspace, never decoded from issue text or from the model.
import { Agent, type AgentTool, type StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai'

export type Message = { role: 'user' | 'assistant'; content: string }
export type Task = {
  name: string
  label: string
  description: string
  run: (signal: AbortSignal) => Promise<string>
}
export type Decision = { tool: string; text: string }
export type Planner = (
  history: Message[],
  tools: Pick<Task, 'name' | 'description'>[],
  signal: AbortSignal,
) => Promise<Decision>
export type Trace = { label: string; state: 'running' | 'done' | 'error' }

export async function runPi(options: {
  text: string
  history: Message[]
  tools: Task[]
  plan: string[]
  decide?: Planner
  // Graph runs have their own read-only steps. Ordinary tools keep the short budget.
  graphRun?: boolean
  signal: AbortSignal
  onTrace: (steps: Trace[]) => void
}) {
  const { text, tools, history, signal, onTrace, plan, decide } = options
  const turns = options.graphRun ? 8 : 4
  const steps = new Map<string, Trace>()
  const results: string[] = []
  const messages: Message[] = [...history.slice(-6), { role: 'user', content: text }]
  const allowed = new Map(tools.map((t) => [t.name, t]))
  const declarations: AgentTool[] = tools.map(({ name, label, description, run }) => ({
    name,
    label,
    description,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_id, _params, stop) {
      const guard = stop ?? signal
      guard.throwIfAborted()
      const output = await run(guard)
      guard.throwIfAborted()
      return { content: [{ type: 'text', text: output }], details: null }
    },
  }))
  const streamFn: StreamFn = async (model, context, opts) => {
    signal.throwIfAborted()
    const last = context.messages.at(-1)
    if (last?.role === 'toolResult') {
      const content = last.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
      if (last.isError) throw Error(content || '工具未能完成操作。')
      results.push(content)
      messages.push(
        { role: 'assistant', content: '已调用 ' + last.toolName },
        { role: 'user', content: '工具返回的数据\n' + content.slice(0, 4000) },
      )
    }
    const candidates = tools
      .filter((t) => !steps.has(t.name))
      .map(({ name, description }) => ({ name, description }))
    let decision: Decision
    // A generated patch must pass through the local diff checker before preview.
    if (
      last?.role === 'toolResult' &&
      last.toolName === 'suggest_patch' &&
      allowed.has('check_patch') &&
      !steps.has('check_patch')
    ) {
      decision = { tool: 'check_patch', text: '' }
    } else if (decide && steps.size < turns)
      decision = await decide(messages, candidates, opts?.signal ?? signal)
    else
      decision = {
        tool: decide ? '' : (plan[steps.size] ?? ''),
        text: results.filter(Boolean).join('\n\n'),
      }
    signal.throwIfAborted()
    const { tool, text: answer } = decision
    if (tool && (!allowed.has(tool) || steps.has(tool) || steps.size >= turns + 1))
      throw Error('已停止重复或超出范围的调用。')
    const reason = tool ? 'toolUse' : 'stop'
    const message: AssistantMessage = {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      timestamp: Date.now(),
      stopReason: reason,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: tool
        ? [{ type: 'toolCall', id: 'task-' + steps.size, name: tool, arguments: {} }]
        : [{ type: 'text', text: answer }],
    }
    const stream = createAssistantMessageEventStream()
    stream.push({ type: 'done', reason, message })
    return stream
  }
  const agent = new Agent({
    streamFn,
    toolExecution: 'sequential',
    initialState: {
      systemPrompt: 'ContribLens · 只调查、检查并提出建议，由用户决定是否写入。',
      tools: declarations,
      model: {
        id: decide ? 'ollama' : 'guided',
        name: decide ? 'Ollama' : '快捷任务',
        api: 'contriblens',
        provider: 'local',
        baseUrl: '',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16384,
        maxTokens: 2048,
      },
    },
  })
  const unsubscribe = agent.subscribe((event) => {
    if (event.type !== 'tool_execution_start' && event.type !== 'tool_execution_end') return
    steps.set(event.toolName, {
      label: allowed.get(event.toolName)?.label ?? event.toolName,
      state: event.type === 'tool_execution_start' ? 'running' : event.isError ? 'error' : 'done',
    })
    onTrace([...steps.values()])
  })
  const stop = () => agent.abort()
  signal.addEventListener('abort', stop, { once: true })
  try {
    signal.throwIfAborted()
    await agent.prompt(text)
    signal.throwIfAborted()
    const last = agent.state.messages.at(-1)
    if (last?.role !== 'assistant' || last.stopReason === 'error')
      throw Error(agent.state.errorMessage || '助手未能完成请求。')
    return last.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n')
  } finally {
    signal.removeEventListener('abort', stop)
    unsubscribe()
  }
}
