/**
 * 从会话事件里提取“本次会话新建的文件”候选。
 * 主机优先用 workspaceChanges 的 before/after 判定；这里提供纯函数兜底与测试。
 */
import path from 'node:path'

/** `deliverables/presented` 事件中 explicitly 交付的文件路径（通常为绝对路径）。 */
export function collectDeliverablePaths(events) {
  const out = []
  for (const e of events ?? []) {
    if (e?.type !== 'deliverables/presented') continue
    const files = e?.data?.files
    if (!Array.isArray(files)) continue
    for (const f of files) {
      if (f !== null && typeof f === 'object' && typeof f.path === 'string' && f.path !== '') out.push(f.path)
    }
  }
  return out
}

/** `apply_patch` 文本中新建或搬入的目标路径（相对项目目录）。 */
export function parsePatchNewPaths(input) {
  const out = []
  for (const line of String(input ?? '').split('\n')) {
    const m = /^\*\*\* (?:Add File|Move to):\s*(.+?)\s*$/.exec(line)
    if (m !== null) out.push(m[1])
  }
  return out
}

/**
 * 没有 workspaceChanges 摘要时的兜底：扫描 write/edit/apply_patch 调用参数。
 * 这是“可能被本次会话写过的文件”，不保证是新建；调用方应只作最后手段。
 */
export function collectFallbackWritePaths(events, cwd) {
  const out = []
  const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
  for (const e of events ?? []) {
    if (e?.type !== 'tool/call') continue
    const name = e?.data?.name
    if (name !== 'write' && name !== 'edit' && name !== 'apply_patch' && name !== 'present') continue
    let args = e?.data?.arguments
    if (typeof args === 'string') {
      try { args = JSON.parse(args) } catch { continue }
    }
    if (args === null || typeof args !== 'object') continue
    if (name === 'write' || name === 'edit') {
      if (typeof args.file_path === 'string' && args.file_path !== '') out.push(path.resolve(base, args.file_path))
    } else if (name === 'apply_patch') {
      for (const p of parsePatchNewPaths(args.input)) out.push(path.resolve(base, p))
    } else if (name === 'present') {
      const files = Array.isArray(args.files) ? args.files : []
      for (const f of files) {
        if (f !== null && typeof f === 'object' && typeof f.path === 'string') out.push(path.resolve(base, f.path))
      }
    }
  }
  return out
}

/** 去重 + 绝对化 + 过滤目录（返回是常规文件的路径）。 */
export async function normalizeFileCandidates(candidates, statFn) {
  const out = []
  const seen = new Set()
  for (const raw of candidates) {
    if (typeof raw !== 'string' || raw === '') continue
    const p = path.resolve(raw)
    if (seen.has(p)) continue
    seen.add(p)
    if (typeof statFn === 'function') {
      try {
        const s = await statFn(p)
        if (!s.isFile()) continue
      } catch {
        continue
      }
    }
    out.push(p)
  }
  return out
}
