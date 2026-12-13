import type { Account, AccountFeatures, AccountQuota, Connection, Directory, Job, JobStatus, Provider, Share } from '../global'

export type Page = 'files' | 'jobs' | 'library' | 'accounts'

export interface ToastMessage {
  id: number
  text: string
  kind: 'success' | 'error'
}

export const providers: Provider[] = ['baidu', 'quark', 'uc', 'xunlei', 'mobile']

export const providerNames: Record<Provider, string> = {
  baidu: '百度网盘',
  quark: '夸克网盘',
  uc: 'UC网盘',
  xunlei: '迅雷云盘',
  mobile: '中国移动云盘',
}

export const providerShortNames: Record<Provider, string> = {
  baidu: '百',
  quark: '夸',
  uc: 'UC',
  xunlei: '迅',
  mobile: '移',
}

export function supports(account: Account | undefined, capability: keyof AccountFeatures): boolean {
  if (!account) return false
  return account.features?.[capability] ?? (account.provider === 'baidu' || account.provider === 'quark')
}

export const connectionNames: Record<Connection, string> = {
  connected: '已连接',
  login_required: '待登录',
  unknown: '待检查',
  error: '连接异常',
}

export const jobStatusNames: Record<JobStatus, string> = {
  queued: '排队中',
  uploading: '上传中',
  transferring: '转存中',
  confirming: '核对中',
  sharing: '分享中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
}

export function rootDirectory(account: Provider | Account): Directory {
  if (typeof account !== 'string' && account.rootDirectory) return { ...account.rootDirectory }
  const provider = typeof account === 'string' ? account : account.provider
  const roots: Record<Provider, string> = { baidu: 'root', quark: '0', uc: '0', xunlei: 'root', mobile: '/' }
  return { id: roots[provider], path: '/', name: '/' }
}

export function invalidFolderName(name: string) {
  return !name || name === '.' || name === '..' || /[\\/\u0000-\u001f]/.test(name)
}

export function timestamp(value?: string) {
  return value ? Date.parse(value) || 0 : 0
}

export function formatDate(value?: string) {
  const time = timestamp(value)
  if (!time) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(time)
}

export function formatBytes(value: number) {
  const bytes = Number.isFinite(value) ? Math.max(0, value) : 0
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / 1024 ** index).toLocaleString('zh-CN', { maximumFractionDigits: index ? 1 : 0 })} ${units[index]}`
}

export function quotaPercent(quota?: AccountQuota) {
  if (!quota || !quota.total || quota.total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((quota.used / quota.total) * 100)))
}

export function quotaFull(account: Account) {
  const quota = account.quota
  return !!quota && quota.total > 0 && quota.used >= quota.total
}

export function isActiveJob(job: Job) {
  return ['queued', 'uploading', 'transferring', 'confirming', 'sharing'].includes(job.status)
}

export function isFailedJob(job: Job) {
  return job.status === 'failed' || job.status === 'interrupted'
}

export function progress(job: Job) {
  return Number.isFinite(job.progress) ? Math.max(0, Math.min(100, job.progress)) : 0
}

export function shareText(share: Share) {
  return share.url + (share.code ? `\n${share.code}` : '')
}

export function shareState(share: Share) {
  return share.status === 'active' && share.expiresAt && timestamp(share.expiresAt) <= Date.now()
    ? 'expired'
    : share.status
}

export function shareStatus(share: Share) {
  return {
    active: '有效',
    expired: '已过期',
    revoked: '已失效',
    unknown: '待核验',
  }[shareState(share)]
}

export function isInvalidShare(share: Share) {
  const state = shareState(share)
  return state === 'expired' || state === 'revoked'
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '操作失败'
}

export function isAuthError(error: unknown) {
  const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : ''
  return /LOGIN_REQUIRED|TOKEN_REQUIRED|login.*required|not logged|unauthori[sz]ed|\b(?:401|403)\b|请.*登录|登录.*(?:失效|过期)|未登录|重新登录|会话.*(?:失效|过期)/i.test(
    `${code} ${errorMessage(error)}`,
  )
}
