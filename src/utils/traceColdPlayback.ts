import { NativeModules } from 'react-native'

const native = NativeModules.TrackPlayerModule as {
  traceColdPlayback?: (stage: string, detail: string) => boolean
} | undefined

export const traceColdPlayback = (stage: string, detail = '') => {
  native?.traceColdPlayback?.(stage, detail)
}
