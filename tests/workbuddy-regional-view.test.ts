import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ChannelPoolSection, type ManagedPoolRegion } from '../src/client/ChannelPoolSection.tsx'

describe('WorkBuddy in the three-column channel pool', () => {
  const regions: Record<string, ManagedPoolRegion> = {
    buddy: { accountCount: 5, enabledCount: 4, credits: 120, render: () => '国内版地区账号管理' },
    workbuddy: { accountCount: 1, enabledCount: 1, credits: 80, render: () => '国际版地区账号管理' },
  }

  it.each([
    ['buddy', '国内版地区账号管理', '国际版地区账号管理'],
    ['workbuddy', '国际版地区账号管理', '国内版地区账号管理'],
  ])('shows %s as logged in from its regional account pool', (active, visible, hidden) => {
    const html = renderToStaticMarkup(createElement(ChannelPoolSection, { regions, active }))
    const loggedIn = html.slice(html.indexOf('>已登录'), html.indexOf('>未登录'))
    expect(loggedIn).toContain('WorkBuddy 国内版')
    expect(loggedIn).toContain('WorkBuddy 国际版')
    expect(loggedIn).toContain('class="ch-n num">5<')
    expect(loggedIn).toContain('class="ch-n num">1<')
    expect(html.match(/<main\b/g)).toHaveLength(1)
    expect(html).toContain(visible)
    expect(html).not.toContain(hidden)
  })
})
