package com.vivo.musicwidgetmix;

import android.app.Activity;
import android.content.ComponentName;
import android.media.browse.MediaBrowser;
import android.media.session.MediaController;
import android.media.session.PlaybackState;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

public final class BrowserSmokeActivity extends Activity {
    private static final String TAG = "LxBrowserSmoke";
    private static final ComponentName BROWSER = new ComponentName("com.luna.music",
            "com.lxwalnut.music.mobile.probe.VivoCardProbeService");
    private final Handler handler = new Handler(Looper.getMainLooper());
    private MediaBrowser browser;

    @Override protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        browser = new MediaBrowser(this, BROWSER, new MediaBrowser.ConnectionCallback() {
            @Override public void onConnected() {
                MediaController controller = new MediaController(BrowserSmokeActivity.this, browser.getSessionToken());
                PlaybackState state = controller.getPlaybackState();
                if (!"TrackPlayer".equals(controller.getTag()) || state == null
                        || state.getState() != PlaybackState.STATE_PAUSED
                        || state.getActions() != PlaybackState.ACTION_PLAY) {
                    Log.e(TAG, "Unexpected cold session: " + controller.getTag() + " " + state);
                    return;
                }
                Log.i(TAG, "connected to TrackPlayer");
                controller.getTransportControls().pause();
                // Give the runner an interval to prove connect and Pause stay silent.
                handler.postDelayed(() -> {
                    Log.i(TAG, "sending explicit Play");
                    controller.getTransportControls().play();
                }, 2500);
            }

            @Override public void onConnectionFailed() {
                Log.e(TAG, "Browser connection failed");
            }
        }, null);
        browser.connect();
    }

    @Override protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        browser.disconnect();
        super.onDestroy();
    }
}
