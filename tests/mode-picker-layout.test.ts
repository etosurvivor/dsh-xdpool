import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ChannelUsagePane } from '../src/client/ChannelUsagePane.tsx'
import { DIST_OPTIONS } from '../src/client/distribution.ts'

describe('channel account strategy controls', () => {
  it('renders all five strategies and marks the inherited strategy', () => {
    const html = renderToStaticMarkup(createElement(ChannelUsagePane, { channel: 'codearts', accountCount: 2 }))
    expect(DIST_OPTIONS).toHaveLength(5)
    expect(html.match(/aria-pressed=/g)).toHaveLength(DIST_OPTIONS.length)
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1)
    expect(html).toContain('跟随全局')
    expect(html).toContain('aria-expanded="false"')
  })

  it('explains the result when a channel has a single account', () => {
    const html = renderToStaticMarkup(createElement(ChannelUsagePane, { channel: 'codearts', accountCount: 1 }))
    expect(html).toContain('这个渠道只有一个账号')
  })
})
