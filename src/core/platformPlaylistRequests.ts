export type PlaylistPlatform = 'wy' | 'tx' | 'kg'

export const createPlaylistRequests = () => {
  const active = new Map<PlaylistPlatform, { version: number; task?: Promise<void> }>()

  const invalidate = (source: PlaylistPlatform, version: number) => {
    if (active.get(source)?.version === version) active.delete(source)
  }

  const refresh = <T>(
    source: PlaylistPlatform,
    version: number,
    isCurrent: () => boolean,
    load: (isFresh: () => boolean) => Promise<T>,
    commit: (data: T) => void
  ): Promise<void> => {
    if (!isCurrent()) return Promise.resolve()
    const existing = active.get(source)
    if (existing?.version === version && existing.task) return existing.task
    const request: { version: number; task?: Promise<void> } = { version }
    const isFresh = () => active.get(source) === request && isCurrent()
    const task = Promise.resolve()
      .then(async () => {
        if (!isFresh()) return
        const data = await load(isFresh)
        if (isFresh()) commit(data)
      })
      .catch((error: unknown) => {
        if (isFresh()) throw error
      })
      .finally(() => {
        if (active.get(source) === request) active.delete(source)
      })
    request.task = task
    active.set(source, request)
    return task
  }
  return { refresh, invalidate }
}

export const playlistRequests = createPlaylistRequests()
