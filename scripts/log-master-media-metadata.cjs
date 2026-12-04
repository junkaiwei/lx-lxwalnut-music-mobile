const fs = require('fs')
const path = require('path')
const file = path.join(__dirname, '..', 'node_modules/react-native-track-player/android/src/main/java/com/guichaguri/trackplayer/service/metadata/MetadataManager.java')
let str = fs.readFileSync(file, 'utf8')
  if (!str.includes('variant=MASTER stage=session')) {
    const notification = 'service.startForeground(1, builder.build());'
    if (!str.includes('session.setMetadata(') || !str.includes(notification)) {
      throw new Error('TrackPlayer metadata logging anchors not found')
    }
    str = str
      .replace(/session\.setMetadata\(/g, 'lxLogSessionMetadata(')
      .replace(notification, '{ ' + notification +
        ' android.util.Log.i("LXMediaMetadata", "variant=MASTER stage=notification id=1"); }')
      .replace(/\}\s*$/, `
    private void lxLogSessionMetadata(MediaMetadataCompat metadata) {
        session.setMetadata(metadata);
        String key = MediaMetadataCompat.METADATA_KEY_DURATION;
        android.util.Log.i("LXMediaMetadata", "variant=MASTER stage=session hasDuration="
                + (metadata != null && metadata.containsKey(key))
                + " durationMs=" + (metadata == null ? 0 : metadata.getLong(key)));
    }
}
`)
    fs.writeFileSync(file, str, 'utf8')
  }
