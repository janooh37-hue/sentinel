import { queryOptions } from '@tanstack/react-query'

import { api } from './api'

// Several screens share these, and the last one to ask decides how the cache treats
// them, so all of them ask with the same mark (see `useKeptRead`).

export const authUsersQuery = queryOptions({
  queryKey: ['auth-users'],
  queryFn: () => api.listAuthUsers(),
  meta: { dropOnRefusal: true },
})

export const userPermissionsQuery = (userId: number) => queryOptions({
  queryKey: ['user-permissions', userId],
  queryFn: () => api.getUserPermissions(userId),
  meta: { dropOnRefusal: true },
})

export const workforceScopesQuery = (userId: number) => queryOptions({
  queryKey: ['user-workforce-scopes', userId],
  queryFn: () => api.getUserWorkforceScopes(userId),
  meta: { dropOnRefusal: true },
})

export const permissionRequestsQuery = queryOptions({
  queryKey: ['permission-requests'],
  queryFn: () => api.listPermissionRequests(),
  meta: { dropOnRefusal: true },
})
