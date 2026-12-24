import { fetchLabel } from './api'
import { retryDelay } from './math'

jest.mock('./api', () => ({
  fetchLabel: jest.fn(() => 'mocked-api'),
}))

describe('mocks and timers', () => {
  it('mocks module factories with jest.mock', () => {
    expect(fetchLabel()).toBe('mocked-api')
    expect(jest.isMockFunction(fetchLabel)).toBe(true)
  })

  it('advances fake timers with jest timer APIs', () => {
    jest.useFakeTimers()
    const callback = jest.fn()
    setTimeout(callback, retryDelay(2))
    jest.advanceTimersByTime(1999)
    expect(callback).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    expect(callback).toHaveBeenCalledTimes(1)
    jest.useRealTimers()
  })
})
