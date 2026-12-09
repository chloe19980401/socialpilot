import { admin, json } from '../_shared/util.ts'

// Maintenance endpoint: invokes existing provider credentials without writing to
// any credential or account table. Each request handles exactly one page.
const graph = 'https://graph.facebook.com/v19.0/'
const youtube = 'https://www.googleapis.com/youtube/v3/'
type Row = { id: string; platform: string; brand_id: string | null; external_id: string }
type Item = { id: string; url: string; title: string; content?: string; thumbnail_url?: string; published_at?: string; likes?: number; comments?: number; views?: number; shares?: number }

class ProviderError extends Error {}
async function api(base: string, path: string, params: Record<string, string>, token?: string) {
  const url = new URL(path, base)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  const r = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
  const d = await r.json()
  if (!r.ok || d.error) {
    const code = d.error?.code
    throw new ProviderError(`平台拒绝读取（HTTP ${r.status}${typeof code === 'number' ? `，代码 ${code}` : ''}）`)
  }
  return d
}

async function youtubePage(account: Row, cursor: string) {
  const key = Deno.env.get('YOUTUBE_API_KEY')
  if (!key || !/^UC[\w-]+$/.test(account.external_id)) throw new ProviderError('YouTube 频道尚未绑定或缺少现有 API 配置')
  const channel = await api(youtube, 'channels', { part: 'contentDetails', id: account.external_id, key })
  const playlistId = channel.items?.[0]?.contentDetails?.relatedPlaylists?.uploads
  if (!playlistId) throw new ProviderError('无法读取频道上传列表')
  const list = await api(youtube, 'playlistItems', { part: 'contentDetails', playlistId, maxResults: '50', ...(cursor ? { pageToken: cursor } : {}), key })
  const ids = (list.items ?? []).map((x: any) => x.contentDetails?.videoId).filter(Boolean)
  const details = ids.length ? await api(youtube, 'videos', { part: 'snippet,statistics,status', id: ids.join(','), key }) : { items: [] }
  const items: Item[] = (details.items ?? []).filter((x: any) =>
    x.status?.privacyStatus === 'public' && x.snippet?.channelId === account.external_id
  ).map((x: any) => ({
    id: x.id, url: `https://www.youtube.com/watch?v=${x.id}`, title: x.snippet.title,
    content: x.snippet.description, published_at: x.snippet.publishedAt,
    thumbnail_url: x.snippet.thumbnails?.medium?.url || x.snippet.thumbnails?.default?.url,
    views: x.statistics?.viewCount, likes: x.statistics?.likeCount, comments: x.statistics?.commentCount,
  }))
  return { items, next: list.nextPageToken || null }
}

async function metaPage(account: Row, cursor: string) {
  const instagram = account.platform === 'instagram'
  const token = instagram ? Deno.env.get('IG_ACCESS_TOKEN') : (Deno.env.get('FB_ACCESS_TOKEN') || Deno.env.get('IG_ACCESS_TOKEN'))
  if (!token || !/^\d+$/.test(account.external_id)) throw new ProviderError('现有平台权限或账号绑定不可用')
  const edge = instagram ? 'media' : 'published_posts'
  const fields = instagram
    ? 'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count'
    : 'id,message,permalink_url,full_picture,created_time,is_published,is_hidden,likes.limit(0).summary(true),comments.limit(0).summary(true),shares'
  const params = { fields, limit: '50', ...(cursor ? { after: cursor } : {}) }
  let page
  try {
    page = await api(graph, `${account.external_id}/${edge}`, params, token)
  } catch (error) {
    if (instagram || !(error instanceof ProviderError) || !error.message.includes('代码 210')) throw error
    // The configured token can be a user token. Ask only for this exact Page
    // using the current grant; never persist, return, rotate or request tokens.
    let pageToken
    try {
      const node = await api(graph, account.external_id, { fields: 'id,access_token' }, token)
      if (node.id === account.external_id && typeof node.access_token === 'string') pageToken = node.access_token
    } catch (e) {
      if (e instanceof ProviderError) throw new ProviderError(`当前授权不能取得目标主页令牌：${e.message}`)
      throw e
    }
    if (!pageToken) throw new ProviderError('当前授权未返回目标主页令牌，无法枚举全部帖子')
    try {
      page = await api(graph, `${account.external_id}/${edge}`, params, pageToken)
    } catch (e) {
      if (!(e instanceof ProviderError) || !e.message.includes('代码 10）')) throw e
      // Metrics can require additional scopes. Try the post directory alone
      // before declaring Page content inaccessible.
      page = await api(graph, `${account.external_id}/${edge}`, {
        ...params, fields: 'id,message,permalink_url,full_picture,created_time,is_published,is_hidden',
      }, pageToken)
    }
  }
  const next = page.paging?.next ? page.paging?.cursors?.after : null
  if (page.paging?.next && !next) throw new ProviderError('平台未返回下一页游标')
  const items: Item[] = (page.data ?? []).filter((x: any) =>
    instagram ? Boolean(x.permalink) : x.is_published !== false && x.is_hidden !== true && Boolean(x.permalink_url)
  ).map((x: any) => ({
    id: x.id, url: instagram ? x.permalink : x.permalink_url,
    title: String(x.caption || x.message || (instagram ? 'Instagram 帖子' : 'Facebook 帖子')).slice(0, 200),
    content: x.caption || x.message || '', published_at: x.timestamp || x.created_time,
    thumbnail_url: instagram ? x.thumbnail_url || (x.media_type !== 'VIDEO' ? x.media_url : undefined) : x.full_picture,
    likes: instagram ? x.like_count : x.likes?.summary?.total_count,
    comments: instagram ? x.comments_count : x.comments?.summary?.total_count,
    shares: x.shares?.count,
  }))
  return { items, next }
}

function postKey(platform: string, href: string) {
  try {
    const url = new URL(href)
    if (platform === 'youtube') return url.searchParams.get('v') || url.pathname.match(/\/(?:shorts|live)\/([^/]+)/)?.[1] || (url.hostname === 'youtu.be' ? url.pathname.slice(1) : null)
    if (platform === 'instagram') return url.pathname.match(/\/(?:p|reel|tv)\/([^/]+)/)?.[1] || null
    return url.searchParams.get('story_fbid') || url.searchParams.get('fbid') || url.pathname.match(/\/posts\/(\d+)/)?.[1] || null
  } catch { return null }
}

async function facebookMetrics(db: ReturnType<typeof admin>, account: Row, after: string) {
  const configured = Deno.env.get('FB_ACCESS_TOKEN') || Deno.env.get('IG_ACCESS_TOKEN')
  if (!configured || !/^\d+$/.test(account.external_id)) throw new ProviderError('没有可用的 Facebook 凭据')
  let token = configured
  try {
    const node = await api(graph, account.external_id, { fields: 'id,access_token' }, configured)
    if (node.id === account.external_id && typeof node.access_token === 'string') token = node.access_token
  } catch { /* Existing Page token can still be tested directly. */ }
  let query = db.from('posts').select('id,external_id,url').eq('account_id', account.id)
    .eq('platform', 'facebook').order('id').limit(8)
  if (after) query = query.gt('id', after)
  const { data: rows, error } = await query
  if (error) throw error
  const specs = [
    ['likes', 'likes.limit(0).summary(true)'],
    ['comments', 'comments.limit(0).summary(true)'],
    ['shares', 'shares'],
    ['views', 'views'],
    ['insights', 'post_video_views'],
    ['attachment', 'attachments{media_type,target}'],
  ] as const
  const jobs = (rows || []).flatMap((row: any) => {
    if (!/^\d+(?:_\d+)?$/.test(row.external_id || '')) return []
    return specs.map(([metric, field]) => ({
      row, metric, relative_url: metric === 'insights'
        ? `${row.external_id}/insights?metric=${field}`
        : `${row.external_id}?fields=${encodeURIComponent(field)}`,
    }))
  })
  async function batch(items: { relative_url: string }[]) {
    if (!items.length) return []
    const response = await fetch(graph, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ batch: JSON.stringify(items.map(({ relative_url }) => ({ method: 'GET', relative_url }))) }),
    })
    const payload = await response.json()
    if (!response.ok || !Array.isArray(payload)) throw new ProviderError(`Meta 批量读取失败（HTTP ${response.status}，代码 ${Number(payload?.error?.code || 0)}）`)
    return payload.map((item: any) => { try { return JSON.parse(item.body) } catch { return null } })
  }
  const responses = await batch(jobs)
  const found = new Map<string, Record<string, any>>()
  jobs.forEach(({ row, metric }, index) => {
    const values = found.get(row.id) || {}
    values[metric] = responses[index]
    found.set(row.id, values)
  })
  const videoJobs = (rows || []).flatMap((row: any) => {
    const t = found.get(row.id)?.attachment?.attachments?.data?.find((a: any) => /video|reel/i.test(a.media_type || ''))
    const videoId = t?.target?.id || (row.url?.includes('/reel/') ? row.external_id?.split('_').pop() : null)
    return /^\d+$/.test(videoId || '') ? [{ row, relative_url: `${videoId}?fields=views` }] : []
  })
  const videoResults = await batch(videoJobs)
  videoJobs.forEach(({ row }, index) => { found.get(row.id)!.video = videoResults[index] })
  const report = []
  for (const row of rows || []) {
    const d = found.get(row.id) || {}
    const values = {
      likes: d.likes?.likes?.summary?.total_count,
      comments: d.comments?.comments?.summary?.total_count,
      shares: d.shares?.shares?.count,
      views: d.views?.views ?? d.video?.views ?? d.insights?.data?.find((x: any) => x.name === 'post_video_views')?.values?.at(-1)?.value,
    }
    const patch = Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0))
    const statuses = Object.fromEntries(Object.keys(values).map((key) => [key,
      Object.hasOwn(patch, key) ? 'read' : key === 'views'
        ? [d.views, d.video, d.insights].filter(Boolean).map((x) => x.error?.code || 'no_value').join('/') || 'not_returned'
        : String(d[key]?.error?.code || 'not_returned'),
    ]))
    const { error: writeError } = await db.from('posts')
      .update({ ...patch, metric_status: statuses }).eq('id', row.id).eq('account_id', account.id).eq('platform', 'facebook')
    if (writeError) throw writeError
    report.push({ url: row.url, statuses })
  }
  return json({ report, next_cursor: rows?.length === 8 ? rows.at(-1)?.id : null })
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: '不支持的请求方式' }, 405)
  const bearer = req.headers.get('Authorization') || ''
  const apikey = req.headers.get('apikey') || ''
  if (!/^Bearer .+/.test(bearer) || !apikey) return json({ error: '仅生产服务身份可导入历史' }, 403)
  // PostgREST verifies the caller can read a service-only table; HEAD/limit=0
  // returns no values and fails for both anon and regular authenticated roles.
  try {
    const access = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/tiktok_account_tokens?select=account_id&limit=0`,
      { method: 'HEAD', headers: { apikey, Authorization: bearer } })
    if (!access.ok) return json({ error: '仅生产服务身份可导入历史' }, 403)
    const { account_id, cursor = '', metrics_only = false } = await req.json()
    if (!/^[0-9a-f-]{36}$/i.test(account_id) || typeof cursor !== 'string' || cursor.length > 2048) return json({ error: '账号或分页参数无效' }, 400)
    const db = admin()
    const { data: account, error } = await db.from('accounts').select('id,platform,brand_id,external_id').eq('id', account_id).maybeSingle()
    if (error || !account || !['youtube', 'instagram', 'facebook'].includes(account.platform)) return json({ error: '未找到支持的账号' }, 404)
    if (metrics_only) {
      if (account.platform !== 'facebook' || (cursor && !/^[0-9a-f-]{36}$/i.test(cursor))) return json({ error: '仅支持 Facebook 指标补录' }, 400)
      return await facebookMetrics(db, account, cursor)
    }
    const page = await (account.platform === 'youtube' ? youtubePage(account, cursor) : metaPage(account, cursor))
    let saved = 0, missingCover = 0, failed = 0
    for (const item of page.items) {
      if (!item.id || !item.url?.startsWith('https://')) { failed++; continue }
      const shortId = item.id.split('_').pop()
      // New canonical records and manually entered legacy URL rows are matched
      // only inside this account. Never reassign records from another account.
      const { data: matches, error: matchError } = await db.from('posts').select('id,external_id,url')
        .eq('account_id', account.id).in('external_id', [...new Set([item.id, shortId])])
      if (matchError) { failed++; continue }
      let existing = matches?.find((m: any) => m.external_id === item.id) || matches?.[0]
      if (!existing) {
        const { data: legacy, error: legacyError } = await db.from('posts').select('id,url').eq('account_id', account.id).is('external_id', null).not('url', 'is', null)
        if (legacyError) { failed++; continue }
        const canonical = postKey(account.platform, item.url)
        existing = legacy?.find((m: any) => m.url === item.url || (canonical && postKey(account.platform, m.url) === canonical))
      }
      const record = {
        account_id: account.id, brand_id: account.brand_id, platform: account.platform,
        external_id: item.id, title: item.title, content: item.content, url: item.url, status: 'published',
        ...(item.published_at ? { published_at: item.published_at } : {}),
        ...(item.thumbnail_url ? { thumbnail_url: item.thumbnail_url } : {}),
        ...Object.fromEntries(Object.entries({ likes: item.likes, comments: item.comments, views: item.views, shares: item.shares }).filter(([, n]) => n != null)),
      }
      const result = existing
        ? await db.from('posts').update(record).eq('id', existing.id).eq('account_id', account.id)
        : await db.from('posts').upsert(record, { onConflict: 'account_id,external_id' })
      if (result.error) failed++
      else { saved++; if (!item.thumbnail_url) missingCover++ }
    }
    return json({ saved, failed, missing_cover: missingCover, next_cursor: page.next, has_more: Boolean(page.next) })
  } catch (error) {
    return error instanceof ProviderError ? json({ error: error.message }, 422) : json({ error: '历史导入请求失败' }, 500)
  }
})
