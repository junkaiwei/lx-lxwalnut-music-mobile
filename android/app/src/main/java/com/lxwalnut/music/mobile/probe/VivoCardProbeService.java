package com.lxwalnut.music.mobile.probe;

import android.content.ComponentName;
import android.content.Intent;
import android.content.ServiceConnection;
import android.os.Bundle;
import android.os.IBinder;
import android.service.media.MediaBrowserService;
import android.util.Log;

import androidx.media3.common.util.UnstableApi;

import com.guichaguri.trackplayer.service.MusicBinder;
import com.guichaguri.trackplayer.service.MusicService;

import java.util.Collections;
import java.util.List;

@UnstableApi
public final class VivoCardProbeService extends MediaBrowserService {
    private static final String TAG = "LxVivoCardProbe";
    private static final String CARD_ACTION = "com.vivo.musicwidgetmix.support.service";
    private boolean bound;
    private final ServiceConnection trackPlayerConnection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            if (getSessionToken() != null) return;
            // The platform completes pending browser connections once it has this token.
            setSessionToken(((MusicBinder) binder).getPlatformSessionToken());
            Log.i(TAG, "using_trackplayer_session");
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            // Both services run in the same process.
        }
    };

    @Override
    public IBinder onBind(Intent intent) {
        if (CARD_ACTION.equals(intent.getAction())) {
            return super.onBind(new Intent(intent).setAction(SERVICE_INTERFACE));
        }
        return super.onBind(intent);
    }

    @Override
    public BrowserRoot onGetRoot(String clientPackageName, int clientUid, Bundle rootHints) {
        if (!MusicService.VIVO_BROWSER_PACKAGE.equals(clientPackageName)) return null;
        if (!bound) {
            Intent trackPlayer = new Intent(this, MusicService.class).setAction(MusicService.BROWSER_BIND);
            bound = bindService(trackPlayer, trackPlayerConnection, BIND_AUTO_CREATE);
        }
        return bound ? new BrowserRoot("lx-vivo-probe", null) : null;
    }

    @Override
    public void onLoadChildren(String parentId, Result<List<MediaItem>> result) {
        result.sendResult(Collections.emptyList());
    }

    @Override
    public void onDestroy() {
        if (bound) unbindService(trackPlayerConnection);
        super.onDestroy();
    }
}
