import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const pack = readFileSync(new URL('../vendor/channel-pack/pack.js', import.meta.url), 'utf8')

function extract(first: string, next: string): string {
  const at = pack.indexOf(first)
  const end = pack.indexOf(next, at + first.length)
  if (at < 0 || end < 0) throw new Error(`Bundled implementation missing: ${first}`)
  return pack.slice(at, end)
}

it('normalizes both native and OpenAI-style definitions for CodeArts, Loomy and Raccoon', () => {
  const toTool = new Function(`${extract('function openAiFunctionTool', 'function serializeMessages(')}\nreturn openAiFunctionTool`)()
  const parameters = { type: 'object', properties: {} }
  expect(toTool({ name: 'lookup', parameters })).toEqual({ type: 'function', function: { name: 'lookup', parameters } })
  expect(toTool({ type: 'function', function: { name: 'lookup', parameters } }))
    .toEqual({ type: 'function', function: { name: 'lookup', parameters } })
  for (const [start, end] of [['CodeArtsAdapter', 'BuddyAdapter'], ['LoomyAdapter', 'RaccoonAdapter'], ['RaccoonAdapter', 'ZcodeAdapter']]) {
    expect(extract(`var ${start} = class`, `var ${end} = class`)).toContain('map(openAiFunctionTool)')
  }
})

it('puts CodeArts tool-result images after the tool reply and leaves text messages intact', () => {
  const serialize = new Function('normalizeHarnessMessages', 'resolveToolPairing', 'stripCourseLeakFromHistoryContent', 'normalizeToolArguments', 'TOOL_RESULT_IMAGE_TEXT', `
    ${extract('function contentToText(content)', 'function isDeepseekV4Model')}
    ${extract('function contentToText2(content)', 'var TOOL_RESULT_IMAGE_TEXT')}
    ${extract('function userContentParts(content, imageUrls)', 'function collectImages(')}
    return serializeMessages
  `)((messages: unknown) => messages, () => ({ keepCallIds: new Set(['t1']), keepResultIds: new Set(['t1']) }),
    (_role: string, blocks: unknown) => blocks, (args: unknown) => args, 'Tool images')
  const picture = { type: 'image', attachment: { attachmentId: 'fixture-pic' } }
  const url = 'data:image/png;base64,eA=='
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'test', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 't1', content: [picture, { type: 'text', text: 'output' }] }] },
    { role: 'user', content: [{ type: 'text', text: 'Next' }] },
  ]
  const wire = serialize(messages, new Map([['fixture-pic', url]]))
  expect(wire.map((message: { role: string }) => message.role)).toEqual(['assistant', 'tool', 'user', 'user'])
  expect(wire[1]).toMatchObject({ tool_call_id: 't1', content: 'output' })
  expect(wire[2].content).toContainEqual({ type: 'image_url', image_url: { url } })
  expect(wire[3].content).toBe('Next')
  expect(serialize([{ role: 'user', content: [picture] }], new Map([['fixture-pic', url]]))[0].content)
    .toEqual([{ type: 'image_url', image_url: { url } }])
})

it('keeps the tool ID and name on MiniMax argument fragments', async () => {
  const consume = new Function('ToolCallId8', `
    ${extract('function mapMinimaxStopReason', '// vendor/channel-pack/src/minimax-adapter.ts')}
    return consumeMinimaxSse
  `)((id: string) => id)
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call-1', name: 'lookup' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
    { type: 'content_block_stop', index: 0 },
  ]
  const body = new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')).body
  const output = []
  for await (const event of consume({ body })) output.push(event)
  expect(output).toContainEqual({ type: 'tool-call-delta', index: 0, id: 'call-1', name: 'lookup', argumentsDelta: '{}' })
})
