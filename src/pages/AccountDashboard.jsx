import { useEffect, useState } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { Activity, FileVideo, Heart, RefreshCw, Users } from 'lucide-react'
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { supabase } from '../lib/supabase'
import { Button, EmptyState } from '../components/ui/Common'
import { Card, StatCard } from '../components/ui/Card'
import PageHeader from '../components/ui/PageHeader'
import { compactCN } from '../lib/format'
import { platformMeta } from '../lib/platforms'
import { useAuth } from '../context/AuthContext'

const number = (n) => n == null ? '—' : compactCN(n)
const date = (d) => d ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(d)) : '—'

export default function AccountDashboard() {
  const { profile } = useAuth()
  return profile?.role === 'designer' ? <Navigate to="/design" replace /> : <AccountDashboardContent />
}

function AccountDashboardContent() {
  const { accountId } = useParams()
  const [version, setVersion] = useState(0)
  const [result, setResult] = useState(null)
  const data = result?.accountId === accountId && result?.version === version ? result : null

  useEffect(() => {
    let active = true
    const update = (value) => { if (active) setResult({ accountId, version, ...value }) }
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
          supabase.from('posts').select('id,title,published_at,views,likes,comments,shares')
            .eq('account_id', accountId)
            .order('published_at', { ascending: false, nullsFirst: false }).limit(20),
        ])
        if (snapshots.error || posts.error) throw snapshots.error || posts.error
        update({ account: account.data, snapshots: snapshots.data || [], posts: posts.data || [] })
      } catch {
        update({ error: true })
      }
    }
    load()
    return () => { active = false }
  }, [accountId, version])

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
        <p className="text-sm text-slate-500">@{account.handle} · {account.connected ? '已连接' : '未连接'} · 最后同步：{date(account.last_synced_at)}</p>
        <div className="grid gap-3 sm:grid-cols-3">
          <StatCard icon={<Users size={20} />} label="粉丝" value={number(account.last_synced_at ? account.followers : null)} />
          <StatCard icon={<Heart size={20} />} label="账号累计获赞" value={number(metrics?.likes)} />
          <StatCard icon={<FileVideo size={20} />} label="平台返回的帖子数" value={number(metrics?.posts_count)} />
        </div>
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
          <h2 className="mb-4 font-semibold">最近导入的帖子（最多 20 条）</h2>
          {data.posts.length ? <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead><tr>{['帖子', '发布时间', '观看', '点赞', '评论', '分享'].map((h) => <th key={h} className="p-2">{h}</th>)}</tr></thead>
              <tbody>{data.posts.map((p) => <tr key={p.id} className="border-t border-slate-100">
                {[p.title || '未命名', date(p.published_at), number(p.views), number(p.likes), number(p.comments), number(p.shares)].map((value, i) => <td key={i} className="p-2">{value}</td>)}
              </tr>)}</tbody>
            </table>
          </div> : <EmptyState title="暂无导入的帖子" hint="此列表只显示当前账号的帖子。" />}
        </Card>
      </>}
  </div>
}
