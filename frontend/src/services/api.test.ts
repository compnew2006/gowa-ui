/**
 * Regression (13 Dec 2026 CRM outage): an expired-session tab kept retrying
 * GET /auth/ws-token forever because the 401 refresh/redirect logic was
 * skipped for every /auth/* endpoint. ws-token is an authenticated endpoint
 * and must go through refresh-then-redirect like any other; only the
 * credential-issuing / must-not-recurse auth endpoints stay exempt.
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('vue-sonner', () => ({ toast: { error: vi.fn() } }))

import { isAuthRefreshExempt } from './api'

describe('isAuthRefreshExempt', () => {
  it('does NOT exempt /auth/ws-token (expired session must refresh or redirect)', () => {
    expect(isAuthRefreshExempt('/auth/ws-token')).toBe(false)
  })

  it.each(['/auth/login', '/auth/refresh', '/auth/logout', '/auth/register', '/auth/sso/providers'])(
    'exempts credential-issuing endpoint %s',
    (url) => {
      expect(isAuthRefreshExempt(url)).toBe(true)
    },
  )

  it('does not exempt normal authenticated endpoints', () => {
    expect(isAuthRefreshExempt('/contacts')).toBe(false)
    expect(isAuthRefreshExempt('/auth/switch-org')).toBe(false)
  })

  it('ignores query strings when matching', () => {
    expect(isAuthRefreshExempt('/auth/login?redirect=%2Fchat')).toBe(true)
    expect(isAuthRefreshExempt('/auth/ws-token?x=1')).toBe(false)
  })

  it('treats missing urls as non-exempt', () => {
    expect(isAuthRefreshExempt(undefined)).toBe(false)
    expect(isAuthRefreshExempt(null)).toBe(false)
    expect(isAuthRefreshExempt('')).toBe(false)
  })
})
