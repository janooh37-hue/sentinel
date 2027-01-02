import { useQuery, type QueryClient } from '@tanstack/react-query'
import { request } from '@/lib/api'
import type { components } from '@/lib/api.types'
import { useAuth } from '@/lib/authContext'

type Schema = components['schemas']
export type FolderKind = 'record' | 'post'
export type FolderDepartment = Schema['FolderDepartmentRead']
export type PostFolder = Schema['PostFolderRead']
export type FolderCondition = Schema['FolderCondition']
export type FolderRule = Schema['FolderRuleRead']
export type RuleWrite = Schema['FolderRuleWrite']
export type RulePreview = Schema['FolderRulePreview']

export const FOLDERS = 'ledger.folders'
export const POST_DRAG_TYPE = 'application/x-gssg-post'
export const folderSelect = 'block min-h-10 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-sm text-foreground pointer-coarse:min-h-11'
const route = '/book-post/folders'

export type FolderNode = { id: number; name: string; parent_id?: number | null }

export function folderTree<T extends FolderNode>(folders: readonly T[]) {
  const byParent = new Map<number | null, T[]>()
  const ids = new Set(folders.map((folder) => folder.id))
  for (const folder of folders) {
    const parent = folder.parent_id != null && ids.has(folder.parent_id) ? folder.parent_id : null
    const siblings = byParent.get(parent)
    if (siblings) siblings.push(folder)
    else byParent.set(parent, [folder])
  }
  const entries: { folder: T; depth: number; path: string[]; ancestorIds: number[] }[] = []
  const visit = (parent: number | null, prefix: string[], ancestorIds: number[]): void => {
    for (const folder of byParent.get(parent) ?? []) {
      const path = [...prefix, folder.name]
      entries.push({ folder, depth: prefix.length, path, ancestorIds })
      visit(folder.id, path, [...ancestorIds, folder.id])
    }
  }
  visit(null, [], [])
  return entries
}

export const folderApi = {
  recordChild: (name: string, team: boolean, parentId: number) =>
    request<Schema['BookFolderRead']>('POST', `${route}/record/subfolders`, { name, team, parent_id: parentId }),
  postFolders: (department: string | null, signal?: AbortSignal) =>
    request<FolderDepartment[]>('GET', `${route}/post${department ? `?${new URLSearchParams({ department })}` : ''}`, undefined, signal),
  postCreate: (name: string, department: string, parentId: number | null) =>
    request<void>('POST', `${route}/post`, { name, department, parent_id: parentId }),
  postRename: (id: number, name: string) =>
    request<void>('PATCH', `${route}/post/${id}/name`, { name }),
  move: (kind: FolderKind, id: number, parentId: number | null) =>
    request<void>('PATCH', `${route}/${kind}/${id}/parent`, { parent_id: parentId }),
  remove: (kind: FolderKind, id: number, destinationId: number | null) =>
    request<void>('POST', `${route}/${kind}/${id}/delete`, { destination_id: destinationId }),
  audience: (id: number, signal?: AbortSignal) =>
    request<Schema['PostFolderAudienceRead']>('GET', `${route}/post/${id}/audience`, undefined, signal),
  setAudience: (id: number, userIds: number[] | null) =>
    request<void>('PUT', `${route}/post/${id}/audience`, { user_ids: userIds }),
  choices: (kind: FolderKind, ids: number[], signal?: AbortSignal) =>
    request<Schema['FolderChoice'][]>('POST', `${route}/${kind}/choices`, { ids }, signal),
  file: (kind: FolderKind, ids: number[], folderId: number, remove = false) =>
    request<Schema['FolderBatchResult']>('POST', `${route}/${kind}/file`, { ids, folder_id: folderId, remove }),
  rules: (kind: FolderKind, signal?: AbortSignal) =>
    request<FolderRule[]>('GET', `${route}/${kind}/rules`, undefined, signal),
  saveRule: (kind: FolderKind, id: number | null, body: RuleWrite) => id == null
    ? request<FolderRule>('POST', `${route}/${kind}/rules`, body)
    : request<FolderRule>('PUT', `${route}/${kind}/rules/${id}`, body),
  deleteRule: (kind: FolderKind, id: number) => request<void>('DELETE', `${route}/${kind}/rules/${id}`),
  previewRule: (kind: FolderKind, id: number, signal?: AbortSignal) =>
    request<RulePreview>('GET', `${route}/${kind}/rules/${id}/preview`, undefined, signal),
  applyRule: (kind: FolderKind, id: number, token: string) =>
    request<Schema['FolderRuleApplied']>('POST', `${route}/${kind}/rules/${id}/apply`, { token }),
  seeNotice: (kind: FolderKind, id: number, invalidatedAt: string) =>
    request<void>('POST', `${route}/${kind}/notices/seen`, { id, invalidated_at: invalidatedAt }),
}

export function usePostFolders(department: string | null) {
  const { user } = useAuth()
  return useQuery({
    queryKey: ['book-post', 'folders', user?.id, department],
    queryFn: ({ signal }) => folderApi.postFolders(department, signal),
    enabled: user != null,
  })
}

export function invalidateFolderData(qc: QueryClient, kind: FolderKind): void {
  void qc.invalidateQueries({ queryKey: ['ld-folders', kind] })
  if (kind === 'record') {
    void qc.invalidateQueries({ queryKey: ['books', 'folders'] })
    void qc.invalidateQueries({ queryKey: ['books', 'routing'] })
  } else {
    void qc.invalidateQueries({ queryKey: ['book-post'] })
  }
}

export function useFolderRules(kind: FolderKind, enabled = true) {
  const { user } = useAuth()
  return useQuery({
    queryKey: ['ld-folders', kind, 'rules', user?.id],
    queryFn: ({ signal }) => folderApi.rules(kind, signal),
    enabled: enabled && user != null,
    refetchInterval: 30_000,
  })
}
