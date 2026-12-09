import assert from 'node:assert/strict'
import test from 'node:test'
import { safeWebUrl } from '../src/lib/accountPostLinks.mjs'

test('original post and thumbnail links accept ordinary web URLs only', () => {
  assert.equal(safeWebUrl('https://www.tiktok.com/@wonlyglobal/video/123'), 'https://www.tiktok.com/@wonlyglobal/video/123')
  for (const value of [null, '', 'javascript:alert(1)', 'data:image/svg+xml,<svg/>', '/relative', 'https://user:pass@example.com/']) {
    assert.equal(safeWebUrl(value), null)
  }
})
