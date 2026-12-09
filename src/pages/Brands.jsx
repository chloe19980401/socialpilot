import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Globe, RefreshCw, Link2, Plus, Trash2, Link as LinkIcon, CheckCircle2, UserPlus } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/AuthContext'
import { syncAll } from '../lib/sync'
import { Card, StatCard } from '../components/ui/Card'
import PageHeader from '../components/ui/PageHeader'
import { Badge, Button, Modal, Field, inputClass, EmptyState } from '../components/ui/Common'
import { platformMeta, PLATFORMS } from '../lib/platforms'
import { compactCN } from '../lib/format'

const PLATFORM_KEYS = Object.keys(PLATFORMS)

export default function Brands() {
  const { profile } = useAuth()
  const isAdmin = profile?.role === 'admin'
  const [tiktokBusy, setTiktokBusy] = useState(null)
  const [brands, setBrands] = useState([])
  const [accounts, setAccounts] = useState([])
  const [loading, setLoading] = useState(true)
  const [modal, setModal] = useState(false)
  const [form, setForm] = useState({ name: '', slug: '' })
  const [accModal, setAccModal] = useState(null) // 绑定账号弹窗：存 brand
  const [accForm, setAccForm] = useState({ platform: 'youtube', profile_url: '', display_name: '' })
  const [syncing, setSyncing] = useState(false)
  const [refreshing, setRefreshing] = useState(false)

  async function tiktokAction(account, authorize) {
    setTiktokBusy(account.id)
    try {
      const { data, error } = await supabase.functions.invoke(authorize ? 'tiktok-oauth' : 'sync-tiktok', {
        body: { account_id: account.id, scope: 'accounts' },
      })
      if (error) {
        const detail = await error.context?.json?.().catch(() => null)
        throw new Error(detail?.error || error.message)
      }
      if (data?.error) throw new Error(data.error)
      if (authorize) {
        const target = new URL(data.url)
        if (target.origin !== 'https://www.tiktok.com' || target.pathname !== '/v2/auth/authorize/') throw new Error('授权地址无效')
        window.location.assign(target.href)
      } else {
        await load()
        alert(data.failed || !data.processed
          ? `@${account.handle} 同步未完整完成，请检查同步记录。`
          : `@${account.handle} 已同步，更新 ${data.posts_upserted || 0} 条帖子。`)
      }
    } catch (e) {
      alert(e.message || 'TikTok 操作失败')
    } finally {
      setTiktokBusy(null)
    }
  }

  async function autoBind() {
    setSyncing(true)
    try {
      const res = await syncAll('accounts')
      const failed = res.filter((r) => r.error)
      if (failed.length) alert('部分平台未配置或失败：\n' + failed.map((f) => `${f.platform}: ${f.error}`).join('\n'))
      await load()
    } catch (e) {
      alert('同步失败：' + (e.message || e))
    } finally {
      setSyncing(false)
    }
  }

  async function load() {
    setLoading(true)
    const [{ data: br }, { data: acc }] = await Promise.all([
      supabase.from('brands').select('*').order('created_at'),
      supabase.from('accounts').select('id, brand_id, platform, handle, display_name, followers, connected').order('created_at'),
    ])
    setBrands(br || [])
    setAccounts(acc || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  // 刷新：重新拉一次品牌/账号数据，图标转一下给反馈（至少转 500ms）
  async function refresh() {
    setRefreshing(true)
    const started = Date.now()
    try {
      await load()
    } finally {
      const wait = 500 - (Date.now() - started)
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      setRefreshing(false)
    }
  }

  const stats = useMemo(() => ({
    brands: brands.length,
    accounts: accounts.length,
    connected: accounts.filter((a) => a.connected).length,
  }), [brands, accounts])

  async function createBrand(e) {
    e.preventDefault()
    if (!form.name) return
    await supabase.from('brands').insert({ name: form.name, slug: form.slug || form.name.toLowerCase() })
    setModal(false)
    setForm({ name: '', slug: '' })
    load()
  }

  async function removeBrand(id) {
    if (!confirm('确定删除该品牌？其下账号也会解绑。')) return
    await supabase.from('brands').delete().eq('id', id)
    load()
  }

  function openAddAccount(brand) {
    setAccForm({ platform: 'youtube', profile_url: '', display_name: '' })
    setAccModal(brand)
  }

  // 从主页链接里提取一个用于显示的 handle
  function handleFromUrl(url) {
    try {
      const u = new URL(url.trim())
      const parts = u.pathname.split('/').filter(Boolean)
      const at = parts.find((p) => p.startsWith('@'))
      if (at) return at.slice(1)
      if (parts.length) return parts[parts.length - 1].replace(/^@/, '')
      return u.hostname
    } catch {
      return url.trim().replace(/^@/, '')
    }
  }

  async function addAccount(e) {
    e.preventDefault()
    const url = accForm.profile_url.trim()
    if (!url) return
    const handle = handleFromUrl(url)
    await supabase.from('accounts').insert({
      brand_id: accModal.id,
      platform: accForm.platform,
      profile_url: url,
      handle,
      display_name: accForm.display_name || accModal.name,
      connected: false,
      followers: 0,
    })
    setAccModal(null)
    load()
  }

  async function removeAccount(id) {
    if (!confirm('解绑该账号？')) return
    await supabase.from('accounts').delete().eq('id', id)
    load()
  }

  return (
    <div>
      <PageHeader
        icon={<Globe size={28} />}
        title="品牌管理"
        subtitle="创建品牌、绑定官方社媒账号，点击「自动绑定社媒链接」自动抓取真实数据"
        actions={
          <>
            <Button onClick={refresh} disabled={refreshing}><RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} /> {refreshing ? '刷新中…' : '刷新'}</Button>
            <Button onClick={autoBind} disabled={syncing}><Link2 size={16} className={syncing ? 'animate-spin' : ''} /> {syncing ? '同步中…' : '自动绑定社媒链接'}</Button>
            <Button variant="primary" onClick={() => setModal(true)}><Plus size={16} /> 创建品牌</Button>
          </>
        }
      />

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard icon={<Globe size={20} />} value={stats.brands} label="品牌数量" />
        <StatCard icon={<LinkIcon size={20} />} value={stats.accounts} label="绑定账号" />
        <StatCard icon={<CheckCircle2 size={20} />} value={stats.connected} label="已连接" />
      </div>

      {brands.length === 0 ? (
        <Card>
          <EmptyState icon={<Globe size={28} />} title={loading ? '加载中…' : '还没有品牌'} hint="点击右上角「创建品牌」开始" />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {brands.map((b) => {
            const acc = accounts.filter((a) => a.brand_id === b.id)
            return (
              <Card key={b.id}>
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-3">
                    <div className="flex h-14 w-14 items-center justify-center rounded-2xl text-xl font-bold text-white" style={{ background: b.color || '#3b6ef6' }}>
                      {b.name[0]?.toUpperCase()}
                    </div>
                    <div>
                      <div className="text-lg font-bold text-slate-900">{b.name}</div>
                      <div className="text-sm text-slate-400">/{b.slug}</div>
                    </div>
                  </div>
                  <div className="flex gap-2 text-slate-400">
                    <button className="hover:text-red-500" onClick={() => removeBrand(b.id)}><Trash2 size={18} /></button>
                  </div>
                </div>

                <div className="mt-4 flex gap-8">
                  <div><div className="text-xl font-bold text-slate-900">{acc.length}</div><div className="text-xs text-slate-400">绑定账号</div></div>
                  <div><div className="text-xl font-bold text-green-600">{acc.filter((a) => a.connected).length}</div><div className="text-xs text-slate-400">已连接</div></div>
                  <div><div className="text-xl font-bold text-slate-900">{compactCN(acc.reduce((s, a) => s + (a.followers || 0), 0))}</div><div className="text-xs text-slate-400">总粉丝</div></div>
                </div>

                <div className="mt-4 border-t border-slate-100 pt-4">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="text-sm font-medium text-slate-600">官方社媒账号</div>
                    <button onClick={() => openAddAccount(b)} className="inline-flex items-center gap-1 text-xs font-medium text-brand-600 hover:text-brand-700">
                      <UserPlus size={14} /> 添加账号
                    </button>
                  </div>
                  {acc.length === 0 ? (
                    <div className="text-xs text-slate-300">暂无账号，点「添加账号」绑定</div>
                  ) : (
                    <div className="space-y-2">
                      {acc.map((a) => {
                        const meta = platformMeta(a.platform)
                        const { Icon } = meta
                        const isTikTok = a.platform?.toLowerCase() === 'tiktok'
                        const canAuthorize = isAdmin && isTikTok && a.handle?.trim().replace(/^@/, '').toLowerCase() !== 'wonlyglobal'
                        return (
                          <div key={a.id} className="flex items-center gap-2 rounded-lg border border-slate-100 px-2.5 py-1.5">
                            <Icon size={16} style={{ color: meta.color }} />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm text-slate-700">{a.display_name} <span className="text-slate-400">@{a.handle}</span></div>
                            </div>
                            <span className="text-xs text-slate-400">{a.connected ? compactCN(a.followers) + ' 粉丝' : '未同步'}</span>
                            {isTikTok && a.handle?.trim().replace(/^@/, '').toLowerCase() === 'wonlysecurity' && (
                              <Link to={`/brands/tiktok/${a.id}`} className="shrink-0 text-sm font-medium text-blue-700 hover:underline">独立看板</Link>
                            )}
                            {canAuthorize && a.connected && <Badge color="green">已授权</Badge>}
                            {isAdmin && isTikTok && (
                              <>
                                {canAuthorize && !a.connected && (
                                  <Button disabled={!!tiktokBusy} onClick={() => tiktokAction(a, true)}>授权 TikTok</Button>
                                )}
                                <Button disabled={!!tiktokBusy} onClick={() => tiktokAction(a, false)}>同步此账号</Button>
                                {canAuthorize && a.connected && (
                                  <details className="relative shrink-0 text-xs text-slate-500">
                                    <summary aria-label={`@${a.handle} 的更多操作`} className="cursor-pointer rounded px-1.5 py-1 hover:bg-slate-100">更多</summary>
                                    <div className="absolute right-0 z-10 mt-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white p-1 shadow-md">
                                      <button type="button" disabled={!!tiktokBusy} className="rounded px-3 py-2 hover:bg-slate-100 disabled:opacity-50" onClick={(e) => {
                                        e.currentTarget.closest('details')?.removeAttribute('open')
                                        tiktokAction(a, true)
                                      }}>重新授权</button>
                                    </div>
                                  </details>
                                )}
                              </>
                            )}
                            <button onClick={() => removeAccount(a.id)} className="text-slate-300 hover:text-red-500"><Trash2 size={14} /></button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </Card>
            )
          })}
        </div>
      )}

      {/* 创建品牌 */}
      <Modal
        open={modal}
        onClose={() => setModal(false)}
        title="创建品牌"
        footer={<><Button onClick={() => setModal(false)}>取消</Button><Button variant="primary" onClick={createBrand}>创建</Button></>}
      >
        <form onSubmit={createBrand} className="space-y-4">
          <Field label="品牌名称">
            <input className={inputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="例如 VIRTAVO" />
          </Field>
          <Field label="标识 (slug)">
            <input className={inputClass} value={form.slug} onChange={(e) => setForm({ ...form, slug: e.target.value })} placeholder="virtavo" />
          </Field>
        </form>
      </Modal>

      {/* 绑定社媒账号 */}
      <Modal
        open={!!accModal}
        onClose={() => setAccModal(null)}
        title={accModal ? `为「${accModal.name}」绑定账号` : '绑定账号'}
        footer={<><Button onClick={() => setAccModal(null)}>取消</Button><Button variant="primary" onClick={addAccount}>绑定</Button></>}
      >
        <form onSubmit={addAccount} className="space-y-4">
          <Field label="平台">
            <select className={inputClass} value={accForm.platform} onChange={(e) => setAccForm({ ...accForm, platform: e.target.value })}>
              {PLATFORM_KEYS.map((k) => <option key={k} value={k}>{platformMeta(k).label}</option>)}
            </select>
          </Field>
          <Field label="主页链接">
            <input className={inputClass} value={accForm.profile_url} onChange={(e) => setAccForm({ ...accForm, profile_url: e.target.value })} placeholder="粘贴完整主页链接，如 https://www.youtube.com/@homevirtavo" />
          </Field>
          <Field label="显示名称（可选）">
            <input className={inputClass} value={accForm.display_name} onChange={(e) => setAccForm({ ...accForm, display_name: e.target.value })} placeholder="例如 VIRTAVO 官方" />
          </Field>
          <p className="text-xs text-slate-400">
            直接粘主页链接最精准。YouTube 频道链接（<code>/channel/UC…</code> 或 <code>/@名字</code>）、
            Instagram（<code>instagram.com/用户名</code>）都可以。绑定后点「自动绑定社媒链接」自动抓数据（需先配好该平台 API 密钥）。
          </p>
        </form>
      </Modal>
    </div>
  )
}
