import { describe, expect, it } from 'vitest'
import { packageDetail, packageProgress } from '../src/client/ChannelPoolSection.tsx'

describe('channel credit package display', () => {
  it('uses the raw remaining points in details and the ratio in the progress bar', () => {
    const bucket = { name: 'TRAE', unit: 'credits', remaining: 1748, total: 1900 }
    expect(packageDetail(bucket)).toBe('1748 / 1900')
    expect(packageProgress(bucket)).toBe(92)
  })

  it('converts only percentage buckets and preserves unknown or zero balances', () => {
    const bucket = { name: 'Gemini', unit: '%', remaining: 62, total: 100 }
    expect(packageDetail(bucket)).toBe('62 / 100')
    expect(packageProgress(bucket)).toBe(62)
    expect(packageProgress({ name: 'TRAE', remaining: 0 })).toBeUndefined()
    expect(packageDetail({ name: 'TRAE', remaining: 0 })).toBe('0')
  })
})
