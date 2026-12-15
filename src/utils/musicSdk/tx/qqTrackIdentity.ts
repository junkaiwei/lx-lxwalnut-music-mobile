export type QQTrackInput = {
  source?: string
  id?: unknown
  songId?: unknown
  songmid?: unknown
  mid?: unknown
  songType?: unknown
  songtype?: unknown
  type?: unknown
  meta?: {
    id?: unknown
    songId?: unknown
    songmid?: unknown
    mid?: unknown
    songType?: unknown
  }
}

export const normalizeQQSongId = (input: unknown) => {
  if (typeof input !== 'string' && (typeof input !== 'number' || !Number.isSafeInteger(input))) return ''
  const value = String(input).trim().replace(/^0+(?=\d)/, '')
  return /^\d+$/.test(value) && value !== '0' ? value : ''
}

const normalizeMid = (input: unknown) => {
  if (typeof input !== 'string') return ''
  const value = input.trim().replace(/^tx_/, '')
  return /^[A-Za-z0-9]+$/.test(value) && !/^\d+$/.test(value) ? value : ''
}

// Old song objects expose numeric songId; the newer meta.songId stores the MID instead.
export const resolveQQTrack = (track?: QQTrackInput | null) => {
  if (!track || (track.source && track.source !== 'tx')) return { songId: '', songMid: '' }
  const { meta } = track
  const songId = normalizeQQSongId(meta?.id) || normalizeQQSongId(track.songId) ||
    normalizeQQSongId(meta?.songId) || normalizeQQSongId(track.id)
  const songMid = normalizeMid(meta?.songmid) || normalizeMid(track.songmid) ||
    normalizeMid(meta?.mid) || normalizeMid(meta?.songId) || normalizeMid(track.mid) ||
    normalizeMid(typeof track.id === 'string' && track.id.startsWith('tx_') ? track.id : '')
  const rawType = meta?.songType ?? track.songType ?? track.songtype ?? track.type
  const readType = typeof rawType === 'number' || (typeof rawType === 'string' && /^\d+$/.test(rawType))
    ? Number(rawType)
    : undefined
  return {
    songId,
    songMid,
    readType: Number.isSafeInteger(readType) && readType! >= 0 ? readType : undefined,
  }
}

// These are public catalog identities, not account or liked-state data. Only exact matches are stored.
const songIdsByMid = new Map<string, string>()

export const rememberQQTrackId = (mid: unknown, id: unknown) => {
  const songMid = normalizeMid(mid)
  const songId = normalizeQQSongId(id)
  if (!songMid || !songId) return
  songIdsByMid.delete(songMid)
  songIdsByMid.set(songMid, songId)
  if (songIdsByMid.size > 10000) {
    const oldest = songIdsByMid.keys().next().value
    if (oldest) songIdsByMid.delete(oldest)
  }
}

export const getQQLikedSongKey = (track?: QQTrackInput | null) => {
  const { songId, songMid } = resolveQQTrack(track)
  return songId || (songIdsByMid.get(songMid) ?? '')
}

// Candidate compatibility mapping. Do not use on the wire until verified with both live channels.
export const toPlaylistWriteType = (type: unknown) => {
  const n = resolveQQTrack({ songType: type }).readType
  if (n === undefined) return
  if (n === 0 || n === 1) return 0
  return [5, 111, 112, 113].includes(n) ? n : 1
}
