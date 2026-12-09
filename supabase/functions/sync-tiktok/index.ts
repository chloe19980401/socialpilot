// =============================================================
// sync-tiktok · TikTok 数据同步（自有账号统计 + 帖子/视频）
//
// Token 来源优先级：
//   1) tiktok_tokens 表（由 tiktok-oauth 授权写入）——过期时用 refresh_token 自动续期
//   2) 兜底：环境变量 TIKTOK_ACCESS_TOKEN（手动贴的静态 token）
// 自动续期需要：TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET
//
// ⚠️ 官方接口只能读「已授权账号自己」的数据，竞品拿不到（只能手动录入）。
// 拉取：
//   · GET  /v2/user/info/  —— 粉丝/点赞/视频总数（scope: user.info.stats）
//   · POST /v2/video/list/ —— 最近视频逐条指标（scope: video.list）→ 写入 posts 表
// 部署：supabase functions deploy sync-tiktok
// 调用：POST { "scope": "accounts" }
// =============================================================
import { admin, json, corsHeaders, snapshot, writeLog } from '../_shared/util.ts'
import { handleOf, LEGACY_HANDLE } from '../_shared/tiktok.ts'

const API = 'https://open.tiktokapis.com/v2'
const CLIENT_KEY = Deno.env.get('TIKTOK_CLIENT_KEY') ?? ''
const CLIENT_SECRET = Deno.env.get('TIKTOK_CLIENT_SECRET') ?? ''

// 取一个有效 access_token：优先读表并在过期时续期，否则回退到静态 secret
async function getToken(db: ReturnType<typeof admin>, account: { id: string; handle: string }, allowRefresh = true): Promise<string> {
  const legacy = handleOf(account.handle) === LEGACY_HANDLE
  const table = legacy ? 'tiktok_tokens' : 'tiktok_account_tokens'
  const key = legacy ? 'id' : 'account_id'
  const id = legacy ? 1 : account.id
  const { data: row, error } = await db.from(table).select('*').eq(key, id).maybeSingle()
  if (error) throw error
  if (!legacy && row && row.handle !== handleOf(account.handle)) return ''
  if (row?.access_token) {
    const exp = row.expires_at ? new Date(row.expires_at).getTime() : 0
    if (exp > Date.now() + 60000) return row.access_token
    if (!allowRefresh) return ''
    if (row.refresh_token && CLIENT_KEY && CLIENT_SECRET) {
      const body = new URLSearchParams({
        client_key: CLIENT_KEY, client_secret: CLIENT_SECRET,
        grant_type: 'refresh_token', refresh_token: row.refresh_token,
      })
      const r = await fetch(`${API}/oauth/token/`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
      })
      const d = await r.json()
      if (r.ok && d.access_token && (legacy ? (!row.open_id || row.open_id === d.open_id) : row.open_id === d.open_id)) {
        const now = Date.now()
        const { data: saved, error: refreshError } = await db.from(table).update({
          access_token: d.access_token,
          refresh_token: d.refresh_token ?? row.refresh_token,
          scope: d.scope ?? row.scope,
          expires_at: new Date(now + Number(d.expires_in || 0) * 1000).toISOString(),
          refresh_expires_at: new Date(now + Number(d.refresh_expires_in || 0) * 1000).toISOString(),
          updated_at: new Date().toISOString(),
        }).eq(key, id).eq('refresh_token', row.refresh_token).select(key).maybeSingle()
        if (refreshError || !saved) throw new Error('授权已变更，请重新同步')
        return d.access_token
      }
    }
    return legacy ? row.access_token : ''
  }
  return legacy && allowRefresh ? (Deno.env.get('TIKTOK_ACCESS_TOKEN') ?? '') : ''
}

async function ownStats(TOKEN: string) {
  const r = await fetch(`${API}/user/info/?fields=follower_count,following_count,likes_count,video_count`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  })
  const d = await r.json()
  const u = d?.data?.user
  if (!u) return null
  return { followers: Number(u.follower_count || 0), likes: Number(u.likes_count || 0), posts_count: Number(u.video_count || 0) }
}

async function ownVideoPage(TOKEN: string, cursor?: number) {
  const fields = 'id,title,video_description,cover_image_url,share_url,create_time,view_count,like_count,comment_count,share_count'
  const r = await fetch(`${API}/video/list/?fields=${fields}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ max_count: 20, ...(cursor == null ? {} : { cursor }) }),
  })
  const d = await r.json()
  if (!r.ok || (d?.error?.code && d.error.code !== 'ok') || !d?.data) throw new Error('TikTok 视频列表读取失败')
  const hasMore = d.data.has_more === true
  if (hasMore && (!Number.isSafeInteger(d.data.cursor) || d.data.cursor < 0 || d.data.cursor === cursor)) {
    throw new Error('TikTok 返回无效分页游标')
  }
  return { videos: d.data.videos ?? [], hasMore, nextCursor: hasMore ? d.data.cursor : null }
}

async function ownVideos(TOKEN: string, maxTotal = 60) {
  const videos: any[] = []
  let cursor: number | undefined
  for (let i = 0; i < 10 && videos.length < maxTotal; i++) {
    const page = await ownVideoPage(TOKEN, cursor)
    videos.push(...page.videos)
    if (!page.hasMore) break
    cursor = page.nextCursor
  }
  return videos.slice(0, maxTotal)
}

function tiktokId(url: string): string | null {
  try { return new URL(url).pathname.match(/\/(?:video|photo)\/(\d+)/)?.[1] ?? null }
  catch { return null }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  const { scope = 'accounts', account_id, import_history, cursor } = await req.json().catch(() => ({}))
  const db = admin()
  const history = import_history === true
  if (history) {
    if (scope !== 'accounts' || typeof account_id !== 'string' ||
      (cursor != null && (!Number.isSafeInteger(cursor) || cursor < 0))) return json({ error: '导入账号或分页参数无效' }, 400)
    const bearer = req.headers.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1]
    if (!bearer) return json({ error: '仅管理员可导入历史帖子' }, 403)
    // Project service role can run the same authorized one-account backfill
    // from deployment tooling; the browser path still requires an active admin.
    if (bearer !== Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')) {
      const { data: { user } } = await db.auth.getUser(bearer)
      if (user) {
        const { data: profile } = await db.from('profiles').select('role,disabled_at').eq('id', user.id).maybeSingle()
        if (profile?.role !== 'admin' || profile.disabled_at) return json({ error: '仅管理员可导入历史帖子' }, 403)
      } else {
        // Verify service privileges via PostgREST, not by trusting JWT claims.
        // Ordinary roles have no SELECT grant on this table; no rows or tokens are fetched.
        const response = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/tiktok_account_tokens?select=account_id&limit=0`, {
          method: 'HEAD', headers: { apikey: req.headers.get('apikey') || '', Authorization: `Bearer ${bearer}` },
        })
        if (!response.ok) return json({ error: '仅管理员可导入历史帖子' }, 403)
      }
    }
  }
  let processed = 0, failed = 0, postsUpserted = 0
  let historyPage: { hasMore: boolean; nextCursor: number | null } | null = null
  const postErrors: string[] = []

  if (scope === 'competitors') {
    await writeLog(db, 'tiktok', 'competitors', 'error', 0, 0, '官方接口不支持抓取任意竞品，需手动录入或第三方数据商')
    return json({ platform: 'tiktok', scope, processed: 0, failed: 0, note: '竞品 TikTok 数据无法通过官方接口自动抓取' })
  }

  const query = db.from('accounts').select('id,brand_id,handle').ilike('platform', 'tiktok')
  const { data: rows, error: queryError } = await (account_id ? query.eq('id', account_id) : query)
  if (queryError) return json({ error: '无法读取 TikTok 账号' }, 400)
  if (!rows?.length) {
    await writeLog(db, 'tiktok', scope, 'error', 0, 0, 'accounts 表里没有 platform=tiktok 的账号')
    return json({ platform: 'tiktok', scope, processed: 0, failed: 0, note: '未找到 TikTok 账号' })
  }

  const legacyCount = account_id
    ? (await db.from('accounts').select('id,handle').ilike('platform', 'tiktok')).data?.filter((a) => handleOf(a.handle) === LEGACY_HANDLE).length
    : rows.filter((a) => handleOf(a.handle) === LEGACY_HANDLE).length
  const skipped: string[] = []
  for (const row of rows) {
  try {
    if (handleOf(row.handle) === LEGACY_HANDLE && legacyCount !== 1) throw new Error('旧账号记录不唯一')
    const TOKEN = await getToken(db, row, !history)
    if (!TOKEN) { skipped.push(handleOf(row.handle)); continue }
    const s = history && cursor != null ? null : await ownStats(TOKEN)
    if (s) {
      const { error: accountError } = await db.from('accounts')
        .update({ followers: s.followers, connected: true, last_synced_at: new Date().toISOString() })
        .eq('id', row.id)
      if (accountError) throw accountError
      await snapshot(db, 'account', row.id, 'tiktok', s)
      processed++
    } else if (!history || cursor == null) {
      failed++
    }

    const page = history ? await ownVideoPage(TOKEN, cursor ?? undefined) : null
    if (page) historyPage = page
    const videos = page ? page.videos : await ownVideos(TOKEN)
    const { data: existingPosts, error: postsError } = await db.from('posts').select('id, url, external_id, account_id').eq('account_id', row.id).ilike('platform', 'tiktok')
    if (postsError) throw postsError
    for (const v of videos) {
      const rec = {
        account_id: row.id,
        brand_id: row.brand_id,
        platform: 'tiktok',
        external_id: String(v.id),
        title: (v.title || v.video_description || '').slice(0, 200) || 'TikTok 视频',
        content: v.video_description || null,
        thumbnail_url: v.cover_image_url || null,
        published_at: v.create_time ? new Date(v.create_time * 1000).toISOString() : null,
        likes: Number(v.like_count || 0),
        views: Number(v.view_count || 0),
        comments: Number(v.comment_count || 0),
        shares: Number(v.share_count || 0),
        status: 'published',
        ...(v.share_url ? { url: v.share_url } : {}),
      }
      const vid = String(v.id)
      // Prefer the manually entered row whose /video/ or /photo/ URL contains
      // this id. Older UI versions left external_id empty for TikTok photos.
      const urlMatch = (existingPosts ?? []).find((p: any) => tiktokId(p.url || '') === vid)
      const idMatches = (existingPosts ?? []).filter((p: any) => p.external_id === vid)
      // Never delete content during metrics sync. Prefer the canonical API row
      // when both an imported row and a manually entered URL exist.
      const existing = idMatches[0] || urlMatch
      const { error } = existing
        ? await db.from('posts').update(rec).eq('id', existing.id).eq('account_id', row.id)
        : await db.from('posts').upsert(rec, { onConflict: 'account_id,external_id' })
      if (!error) {
        postsUpserted++
      } else {
        failed++
        postErrors.push(`${vid}: ${error.message}`)
      }
    }
  } catch (_e) {
    failed++
  }
  }

  if (skipped.length === rows.length) return json({ error: '所选 TikTok 尚未授权或授权已过期，请先完成授权', skipped }, 400)
  const message = `posts_upserted=${postsUpserted}${postErrors.length ? `; ${postErrors.slice(0, 3).join(' | ')}` : ''}`
  await writeLog(db, 'tiktok', scope, failed ? 'partial' : 'success', processed, failed, message)
  return json({ platform: 'tiktok', scope, processed, failed, skipped, posts_upserted: postsUpserted, errors: postErrors.slice(0, 5),
    ...(history ? { has_more: historyPage?.hasMore ?? false, next_cursor: historyPage?.nextCursor ?? null } : {}) })
})
