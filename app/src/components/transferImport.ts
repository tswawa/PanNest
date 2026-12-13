import type { ParsedShareLink, TransferImport } from '../global'

export const linkLimit = 200

export function emptyImport(): TransferImport {
  return { links: [], duplicates: 0, invalid: 0, unsupported: 0, overflow: 0, conflicts: [] }
}

// Match transferKey for already parsed links across imports. Only Baidu's
// short route prefixes the id with a 1; an init surl is already the id.
export function linkKey(value: string) {
  const url = new URL(value)
  const path = url.pathname.replace(/\/$/, '')
  const token = path.slice('/s/'.length)
  if (url.hostname === 'pan.quark.cn') return `quark:${token}`
  if (['drive.uc.cn', 'pan.uc.cn'].includes(url.hostname)) return `uc:${token}`
  if (url.hostname === 'pan.xunlei.com') return `xunlei:${token}`
  if (['yun.139.com', 'caiyun.139.com'].includes(url.hostname)) {
    const part = path === '/m/i' ? url.search.slice(1) : url.hash.replace(/^#\/(?:w\/i|share)\//, '')
    return `mobile:${part.split(/[?&/]/)[0]}`
  }
  if (!['pan.baidu.com', 'yun.baidu.com'].includes(url.hostname)) return `${url.origin}${path}${url.hash}`
  return `baidu:${path === '/share/init' ? url.searchParams.get('surl') : token.replace(/^1/, '')}`
}

export function withCode(link: ParsedShareLink, code: string): ParsedShareLink {
  const url = new URL(link.url)
  if (link.provider === 'mobile') {
    // Keep the bare short-link query intact. Codes are editable separately.
    if (url.pathname === '/m/i') url.search = url.search.split('&')[0]!
    else url.hash = url.hash.split(/[?&]/)[0]!
    return { ...link, url: url.href, code }
  }
  const key = link.provider === 'xunlei' && url.searchParams.has('pass_code') ? 'pass_code' : 'pwd'
  if (url.searchParams.has(key)) {
    if (code) url.searchParams.set(key, code)
    else url.searchParams.delete(key)
  }
  return { ...link, url: url.href, code }
}

export function mergeImports(first: TransferImport, next: TransferImport): TransferImport {
  const report = emptyImport()
  const links = new Map<string, ParsedShareLink>()
  const conflicts = new Set<string>()
  for (const part of [first, next]) {
    report.invalid += part.invalid
    report.unsupported += part.unsupported
    report.duplicates += part.duplicates
    report.overflow += part.overflow
    for (const url of part.conflicts) conflicts.add(linkKey(url))
    for (const link of part.links) {
      const key = linkKey(link.url)
      const existing = links.get(key)
      if (existing) {
        report.duplicates++
        const merged = !existing.code && link.code ? withCode(existing, link.code) : existing
        const sameCode = link.provider === 'baidu' || link.provider === 'quark'
          ? merged.code.toLowerCase() === link.code.toLowerCase()
          : merged.code === link.code
        if (link.code && !sameCode) conflicts.add(key)
        links.set(key, !merged.name && link.name ? { ...merged, name: link.name } : merged)
      } else if (links.size < linkLimit) {
        links.set(key, link)
      } else {
        report.overflow++
      }
    }
  }
  report.links = [...links.values()]
  report.conflicts = [...links].filter(([key]) => conflicts.has(key)).map(([, link]) => link.url)
  return report
}

export async function readTransferFile(file: File) {
  if (!/\.(txt|csv)$/i.test(file.name)) throw new Error('仅支持 TXT、CSV 文件')
  if (file.size > 8 * 1024 * 1024) throw new Error('文件超过 8 MB，请分批导入')
  const buffer = await file.arrayBuffer()
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    text = new TextDecoder('gb18030', { fatal: true }).decode(buffer)
  }
  if (!text.trim()) throw new Error('文件为空')
  return text
}
