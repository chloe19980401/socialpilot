import { useEffect, useState } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { Activity, Clock, ExternalLink, FileVideo, Heart, ImageOff, RefreshCw, Users } from 'lucide-react'
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { supabase } from '../lib/supabase'
import { Button, EmptyState } from '../components/ui/Common'
import { Card, StatCard } from '../components/ui/Card'
import PageHeader from '../components/ui/PageHeader'
import { compactCN } from '../lib/format'
import { platformMeta } from '../lib/platforms'
import { useAuth } from '../context/AuthContext'
import { safeWebUrl } from '../lib/accountPostLinks.mjs'

const number = (n) => n == null ? '—' : compactCN(n)
const date = (d) => d ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(d)) : '—'
const PAGE_SIZE = 25
const nairobiTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23',
})

function NairobiClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const tick = () => setNow(new Date())
    const timer = window.setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [])
  return <div className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-900">
    <Clock size={16} aria-hidden="true" />
    <span>内罗毕实时 · 东非时间（UTC+3）</span>
    <time className="font-semibold tabular-nums" dateTime={now.toISOString()}>{nairobiTime.format(now)}</time>
  </div>
}

function PostMetric({ post, metric, facebook }) {
  if (!facebook || post.metric_status?.[metric] === 'read') return number(post[metric])
  const status = post.metric_status?.[metric]
  const reason = status === '10' ? 'Meta 权限不足' : status === '100' ? 'Meta 不支持此对象或字段'
    : status ? 'Meta 未返回此指标' : '尚未核验此指标'
  return <span className="text-slate-400" title={reason} aria-label={reason}>—</span>
}

function PostCover({ url }) {
  const src = safeWebUrl(url)
  const [broken, setBroken] = useState(false)
  return src && !broken
    ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="h-12 w-20 shrink-0 rounded object-cover" />
    : <span title="暂无封面" className="flex h-12 w-20 shrink-0 items-center justify-center rounded bg-slate-100 text-slate-400"><ImageOff size={18} /></span>
}

export default function AccountDashboard() {
  const { profile } = useAuth()
  const { accountId } = useParams()
  return profile?.role === 'designer' ? <Navigate to="/design" replace /> : <AccountDashboardContent key={accountId} isAdmin={profile?.role === 'admin'} />
}

function AccountDashboardContent({ isAdmin }) {
  const { accountId } = useParams()
  const [version, setVersion] = useState(0)
  const [result, setResult] = useState(null)
  const [page, setPage] = useState(0)
  const [importStatus, setImportStatus] = useState(null)
  const [importing, setImporting] = useState(false)
  const data = result?.accountId === accountId && result?.version === version && result?.page === page ? result : null

  useEffect(() => {
    let active = true
    const update = (value) => { if (active) setResult({ accountId, version, page, ...value }) }
    async function load() {
      try {
        const account = await supabase.from('accounts').select('id,handle,display_name,platform,followers,connected,last_synced_at')
          .eq('id', accountId).maybeSingle()
        if (account.error) throw account.error
        if (!account.data) {
          update({ missing: true })
          return
        }
        const [snapshots, posts] = await Promise.all([
          supabase.from('metric_snapshots').select('captured_at,followers,likes,posts_count')
            .eq('subject_type', 'account').eq('subject_id', accountId)
            .order('captured_at', { ascending: false }).limit(30),
          supabase.from('posts').select(`id,title,published_at,views,likes,comments,shares,url,thumbnail_url${account.data.platform?.toLowerCase() === 'facebook' ? ',metric_status' : ''}`, { count: 'exact' })
            .eq('account_id', accountId)
            .order('published_at', { ascending: false, nullsFirst: false }).order('id', { ascending: false })
            .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1),
        ])
        if (snapshots.error || posts.error) throw snapshots.error || posts.error
        if (page && page * PAGE_SIZE >= (posts.count || 0)) {
          if (active) setPage(Math.max(0, Math.ceil((posts.count || 0) / PAGE_SIZE) - 1))
          return
        }
        update({ account: account.data, snapshots: snapshots.data || [], posts: posts.data || [], total: posts.count || 0 })
      } catch {
        update({ error: true })
      }
    }
    load()
    return () => { active = false }
  }, [accountId, version, page])

  async function importHistory() {
    setImporting(true)
    setImportStatus(null)
    let cursor = null
    let saved = 0
    const seen = new Set()
    try {
      do {
        const { data, error } = await supabase.functions.invoke('sync-tiktok', {
          body: { scope: 'accounts', account_id: accountId, import_history: true, ...(cursor == null ? {} : { cursor }) },
        })
        saved += Number(data?.posts_upserted || 0)
        if (error || data?.error || data?.failed) throw new Error(data?.error || '平台或保存接口返回错误')
        if (data?.has_more === false) break
        cursor = data?.next_cursor
        if (cursor == null || seen.has(cursor)) throw new Error('平台未返回有效的下一页')
        seen.add(cursor)
      } while (true)
      setImportStatus({ message: `已读取 TikTok API 可返回的全部公开视频，更新 ${saved} 条帖子。` })
    } catch (error) {
      setImportStatus({ error: true, message: `导入未完成，已更新 ${saved} 条：${error.message}` })
    } finally {
      setPage(0)
      setVersion((v) => v + 1)
      setImporting(false)
    }
  }

  const account = data?.account
  const metrics = data?.snapshots?.[0]
  const platform = platformMeta(account?.platform)
  return <div className="space-y-5">
    <PageHeader icon={<Activity size={25} />} title={account ? `${account.display_name || '@' + account.handle} · ${platform.label} 独立看板` : '账号独立看板'}
      subtitle="仅显示此账号的数据，不合并同品牌其他账号"
      actions={<div className="flex items-center gap-3">
        <Link to="/brands" className="text-sm text-blue-700 hover:underline">返回品牌管理</Link>
        <Button onClick={() => setVersion((v) => v + 1)} disabled={!data}><RefreshCw size={14} />刷新看板</Button>
      </div>} />
    {!data ? <p className="py-12 text-center text-slate-500">加载中…</p>
      : !account ? <Card><EmptyState title={data.error ? '读取失败，请刷新重试' : '找不到这个社媒账号'} /></Card>
      : <>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-slate-500">@{account.handle} · {account.connected ? '已连接' : '未连接'} · 最后同步：{date(account.last_synced_at)}</p>
          {account.platform?.toLowerCase() === 'tiktok' && account.handle?.toLowerCase().replace(/^@/, '') === 'wonlysecurity' && <NairobiClock />}
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <StatCard icon={<Users size={20} />} label="粉丝" value={number(account.last_synced_at ? account.followers : null)} />
          <StatCard icon={<Heart size={20} />} label="账号累计获赞" value={number(metrics?.likes)} />
          <StatCard icon={<FileVideo size={20} />} label={`${platform.label} 帖子数（最近同步）`} value={number(metrics?.posts_count)} />
        </div>
        <p className="text-xs text-slate-500">平台帖子数来自最近一次统计快照；下方是 SocialPilot 累计导入的帖子，两个数字可能不同。</p>
        <Card>
          <h2 className="mb-4 font-semibold">最近 30 个快照 · 粉丝趋势</h2>
          {data.snapshots.length ? <ResponsiveContainer width="100%" height={240}>
            <LineChart data={[...data.snapshots].reverse()}>
              <CartesianGrid strokeDasharray="4 4" /><XAxis dataKey="captured_at" /><YAxis allowDecimals={false} />
              <Tooltip /><Line dataKey="followers" name="粉丝" stroke="#2563eb" />
            </LineChart>
          </ResponsiveContainer> : <EmptyState title="暂无趋势数据" />}
        </Card>
        <Card>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">累计已导入帖子（{data.total} 条）</h2>
            {isAdmin && account.platform?.toLowerCase() === 'tiktok' && (
              <Button disabled={importing || !account.connected} onClick={importHistory}>{importing ? '正在分批导入…' : '导入全部公开 TikTok 帖子'}</Button>
            )}
          </div>
          {importStatus && <p role="status" className={`mb-3 text-sm ${importStatus.error ? 'text-red-700' : 'text-green-700'}`}>{importStatus.message}</p>}
          {account.platform?.toLowerCase() === 'facebook' && <p className="mb-3 text-xs text-slate-500">— 表示未核验、权限不足或 Meta 未返回数值，不等于 0；悬停可查看原因。</p>}
          {data.posts.length ? <div className="overflow-x-auto">
            <table className="w-full min-w-[660px] text-left text-sm">
              <thead><tr>{['帖子', '发布时间', '观看', '点赞', '评论', '分享'].map((h) => <th key={h} className="whitespace-nowrap p-2">{h}</th>)}</tr></thead>
              <tbody>{data.posts.map((p) => {
                const url = safeWebUrl(p.url)
                const content = <><PostCover key={p.thumbnail_url} url={p.thumbnail_url} /><span>{p.title || '未命名'}</span></>
                return <tr key={p.id} className="border-t border-slate-100">
                  <td className="p-2">
                    {url ? <a href={url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-3 text-blue-700 hover:underline">{content}<ExternalLink size={14} className="shrink-0" /></a>
                      : <div className="flex items-center gap-3">{content}<span className="shrink-0 text-xs text-slate-400">无原帖链接</span></div>}
                  </td>
                  <td className="whitespace-nowrap p-2">{date(p.published_at)}</td>
                  {['views', 'likes', 'comments', 'shares'].map((metric) => <td key={metric} className="whitespace-nowrap p-2">
                    <PostMetric post={p} metric={metric} facebook={account.platform?.toLowerCase() === 'facebook'} />
                  </td>)}
                </tr>
              })}</tbody>
            </table>
          </div> : <EmptyState title="暂无导入的帖子" hint="此列表只显示当前账号的帖子。" />}
          {data.total > PAGE_SIZE && <div className="mt-4 flex items-center justify-end gap-3 text-sm">
            <Button disabled={page === 0} onClick={() => setPage((p) => p - 1)}>上一页</Button>
            <span>第 {page + 1} / {Math.ceil(data.total / PAGE_SIZE)} 页</span>
            <Button disabled={(page + 1) * PAGE_SIZE >= data.total} onClick={() => setPage((p) => p + 1)}>下一页</Button>
          </div>}
        </Card>
      </>}
  </div>
}
