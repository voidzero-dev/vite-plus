import { logoHref } from './logo'

describe('assets', () => {
  it('maps svg imports through moduleNameMapper', () => {
    expect(logoHref).toBe('mocked-svg-asset')
  })

  it('keeps an inline snapshot of the summary', () => {
    expect({ ok: true, count: 3 }).toMatchInlineSnapshot(`
{
  "count": 3,
  "ok": true,
}
`)
  })
})
