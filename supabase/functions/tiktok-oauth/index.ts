import { admin, corsHeaders, json } from '../_shared/util.ts'
import { handleOf, LEGACY_HANDLE } from '../_shared/tiktok.ts'

const api = 'https://open.tiktokapis.com/v2'
const redirectUri = `${Deno.env.get('SUPABASE_URL')}/functions/v1/tiktok-oauth`
const scopes = ['user.info.basic', 'user.info.profile', 'user.info.stats', 'video.list']

function page(message: string, status = 400) {
  // Only fixed messages are rendered; never echo codes, provider errors or tokens.
  return new Response(`<!doctype html><meta charset="utf-8"><title>TikTok 授权</title><p>${message}</p><a href="https://socialwonly.foreverdoodle.com/#/brands">返回 SocialPilot</a>`, {
    status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  })
}

async function enabledAdmin(db: ReturnType<typeof admin>, id: string) {
  const { data } = await db.from('profiles').select('role,disabled_at').eq('id', id).maybeSingle()
  return data?.role === 'admin' && !data.disabled_at
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const db = admin()
  const clientKey = Deno.env.get('TIKTOK_CLIENT_KEY')
  const clientSecret = Deno.env.get('TIKTOK_CLIENT_SECRET')
  try {
    if (req.method === 'POST') {
      const bearer = req.headers.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1]
      const { data: { user } } = bearer ? await db.auth.getUser(bearer) : { data: { user: null } }
      if (!user || !await enabledAdmin(db, user.id)) return json({ error: '仅管理员可授权 TikTok' }, 403)
      if (!clientKey || !clientSecret) return json({ error: 'TikTok 客户端未配置' }, 503)
      const { account_id } = await req.json()
      const { data: account } = await db.from('accounts').select('id,handle,platform').eq('id', account_id).maybeSingle()
      const handle = handleOf(account?.handle)
      if (account?.platform?.toLowerCase() !== 'tiktok' || !handle || handle === LEGACY_HANDLE) {
        return json({ error: '请选择新 TikTok 账号；原 @wonlyglobal 连接不通过此入口更新' }, 400)
      }
      const state = crypto.randomUUID() + crypto.randomUUID()
      const { error } = await db.from('tiktok_oauth_states').insert({
        state, account_id: account.id, actor_id: user.id, handle,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
      })
      if (error) return json({ error: '无法发起授权，请检查数据库迁移' }, 500)
      const query = new URLSearchParams({ client_key: clientKey, scope: scopes.join(','), response_type: 'code', redirect_uri: redirectUri, state })
      return json({ url: `https://www.tiktok.com/v2/auth/authorize/?${query}` })
    }
    if (req.method !== 'GET') return page('不支持的请求方式', 405)
    const params = new URL(req.url).searchParams
    const state = params.get('state') || ''
    const code = params.get('code')
    if (!code || state.length !== 72 || !clientKey || !clientSecret) return page('授权未完成，请从品牌管理重新发起。')
    const { data: saved } = await db.from('tiktok_oauth_states').delete().eq('state', state)
      .gt('expires_at', new Date().toISOString()).select('account_id,actor_id,handle').maybeSingle()
    if (!saved || !await enabledAdmin(db, saved.actor_id)) return page('授权已过期或已使用，请重新发起。')
    const { data: account } = await db.from('accounts').select('handle,platform').eq('id', saved.account_id).maybeSingle()
    if (account?.platform?.toLowerCase() !== 'tiktok' || handleOf(account.handle) !== saved.handle || saved.handle === LEGACY_HANDLE) {
      return page('目标账号已变更，未保存授权。')
    }
    const tokenResponse = await fetch(`${api}/oauth/token/`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_key: clientKey, client_secret: clientSecret, code, grant_type: 'authorization_code', redirect_uri: redirectUri }),
    })
    const token = await tokenResponse.json()
    if (!tokenResponse.ok || !token.open_id || !token.access_token || !token.refresh_token ||
        !scopes.every((scope) => String(token.scope).split(',').map((s) => s.trim()).includes(scope))) {
      return page('TikTok 未授予所需的只读权限，未保存授权。')
    }
    const profileResponse = await fetch(`${api}/user/info/?fields=open_id,username`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
    })
    const profile = (await profileResponse.json())?.data?.user
    if (!profileResponse.ok || profile?.open_id !== token.open_id || handleOf(profile?.username) !== saved.handle) {
      return page('TikTok 登录账号与所选账号不一致，未保存授权。')
    }
    const { data: legacy, error: legacyError } = await db.from('tiktok_tokens').select('open_id').eq('id', 1).maybeSingle()
    if (legacyError || legacy?.open_id === token.open_id) return page('此身份属于原连接或无法核对原连接，未保存授权。')
    const record = {
      account_id: saved.account_id, open_id: token.open_id, handle: saved.handle,
      access_token: token.access_token, refresh_token: token.refresh_token, scope: token.scope,
      expires_at: new Date(Date.now() + Number(token.expires_in) * 1000).toISOString(),
      refresh_expires_at: new Date(Date.now() + Number(token.refresh_expires_in) * 1000).toISOString(),
      updated_at: new Date().toISOString(),
    }
    // Reauthorize the same identity only. A different identity cannot replace a stored connection.
    const { data: existing, error: readError } = await db.from('tiktok_account_tokens').select('open_id').eq('account_id', saved.account_id).maybeSingle()
    if (readError || (existing && existing.open_id !== token.open_id)) return page('账号身份不一致，未保存授权。')
    const result = existing
      ? await db.from('tiktok_account_tokens').update(record).eq('account_id', saved.account_id).eq('open_id', token.open_id).select('account_id').single()
      : await db.from('tiktok_account_tokens').insert(record).select('account_id').single()
    if (result.error) return page('授权未保存：此 TikTok 身份可能已绑定，或数据库不可用。')
    return page('授权成功。请返回品牌管理，同步刚连接的 TikTok 账号。', 200)
  } catch {
    return req.method === 'POST' ? json({ error: 'TikTok 授权启动失败' }, 500) : page('授权未保存，请重新发起。')
  }
})
