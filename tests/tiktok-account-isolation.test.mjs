import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'

const source = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const sync = source('supabase/functions/sync-tiktok/index.ts')
const oauth = source('supabase/functions/tiktok-oauth/index.ts')
const publish = source('supabase/functions/publish-content/index.ts')
const helper = source('supabase/functions/_shared/tiktok.ts')
const getTokenCode = sync.slice(sync.indexOf('async function getToken('), sync.indexOf('async function ownStats'))
const makeGetToken = new Function('Deno', 'fetch', stripTypeScriptTypes(
  helper.replaceAll('export ', '') + '\nconst API = "https://example.invalid"; const CLIENT_KEY = "test"; const CLIENT_SECRET = "test";\n' + getTokenCode,
) + '\nreturn getToken')

test('old and new TikTok accounts use separate token rows; missing new authorization never falls back', async () => {
  const calls = []
  const getToken = makeGetToken({ env: { get: () => 'legacy-static' } }, () => assert.fail('unexpected refresh'))
  let record = null
  const db = { from: (table) => ({ select: () => ({ eq: (key, id) => {
    calls.push([table, key, id])
    return { maybeSingle: async () => ({ data: record }) }
  } }) }) }
  assert.equal(await getToken(db, { id: 'old', handle: '@WONLYGLOBAL' }), 'legacy-static')
  assert.equal(await getToken(db, { id: 'new', handle: 'wonlysecurity' }), '')
  record = { handle: 'wonlysecurity', access_token: 'isolated-token', expires_at: new Date(Date.now() + 300_000).toISOString() }
  assert.equal(await getToken(db, { id: 'new', handle: 'wonlysecurity' }), 'isolated-token')
  assert.equal(await getToken(db, { id: 'new', handle: 'changed' }), '')
  assert.deepEqual(calls, [
    ['tiktok_tokens', 'id', 1],
    ['tiktok_account_tokens', 'account_id', 'new'],
    ['tiktok_account_tokens', 'account_id', 'new'],
    ['tiktok_account_tokens', 'account_id', 'new'],
  ])
})

test('callback never writes the legacy token and checks the requested TikTok identity', () => {
  assert.doesNotMatch(oauth, /from\('tiktok_tokens'\)\.(?:insert|update|upsert|delete)/)
  assert.match(oauth, /tiktok_oauth_states'\)\.delete\(\)\.eq\('state', state\)/)
  assert.match(oauth, /profile\?\.open_id !== token\.open_id \|\| handleOf\(profile\?\.username\) !== saved\.handle/)
  assert.match(oauth, /existing\.open_id !== token\.open_id/)
})

test('post writes respect account ownership and new TikTok cannot publish through the old token', () => {
  assert.match(sync, /from\('posts'\)\.select\([^\n]+\.eq\('account_id', row\.id\)/)
  assert.match(sync, /update\(rec\)\.eq\('id', existing\.id\)\.eq\('account_id', row\.id\)/)
  assert.match(publish, /!== 'wonlyglobal'\) \{\s*throw new PublishError[^\n]+\n\s*\}\s*const token = await tiktokToken/)
})
