package com.guichaguri.trackplayer.service;

import android.os.SystemClock;
import android.util.Log;

public final class ColdPlaybackTrace {
    private static final String TAG = "LXColdStart";
    private static int attempt;
    private static long receivedAt = -1;
    private static long initializedAt = -1;
    private static long observeUntil = -1;

    private ColdPlaybackTrace() {}

    static void input(long time, String detail) {
        Log.i(TAG, "stage=media_button t_ms=" + time + " " + detail);
    }

    static synchronized void received(long time, String source) {
        receivedAt = time;
        observeUntil = time + 300_000;
        initializedAt = -1;
        attempt++;
        Log.i(TAG, "attempt=" + attempt + " stage=native_received source=" + source
                + " t_ms=" + receivedAt);
    }

    public static synchronized void step(String stage, String detail) {
        if (receivedAt < 0) return;
        Log.i(TAG, "attempt=" + attempt + " stage=" + stage
                + " t_ms=" + SystemClock.elapsedRealtime() + " " + detail);
    }

    public static synchronized boolean isObserving() {
        return SystemClock.elapsedRealtime() <= observeUntil;
    }

    // Keep observing audio output and cleanup after the first PLAYING marker.
    public static synchronized void observe(String stage, String detail) {
        long time = SystemClock.elapsedRealtime();
        if (time > observeUntil) return;
        Log.i(TAG, "attempt=" + attempt + " stage=" + stage + " t_ms=" + time
                + " wall_ms=" + System.currentTimeMillis() + " " + detail);
    }

    // A foreground UI session can be swiped away without a prior media-button attempt.
    public static void widgetLifecycle(String stage, String detail) {
        Log.i(TAG, "stage=" + stage + " t_ms=" + SystemClock.elapsedRealtime()
                + " wall_ms=" + System.currentTimeMillis() + " " + detail);
    }

    public static synchronized void initialized(boolean restored) {
        if (receivedAt < 0 || initializedAt >= 0) return;
        initializedAt = SystemClock.elapsedRealtime();
        Log.i(TAG, "attempt=" + attempt + " stage=initializePlayback_done t_ms=" + initializedAt
                + " init_ms=" + (initializedAt - receivedAt) + " restored=" + restored);
    }

    static synchronized void playing(String trackId) {
        if (receivedAt < 0 || initializedAt < 0 || trackId == null || trackId.isEmpty()
                || trackId.endsWith("//default") || trackId.endsWith("//default//restorePlay")) return;
        long now = SystemClock.elapsedRealtime();
        Log.i(TAG, "attempt=" + attempt + " stage=first_real_playing t_ms=" + now
                + " init_ms=" + (initializedAt - receivedAt)
                + " after_init_ms=" + (now - initializedAt) + " total_ms=" + (now - receivedAt));
        clear();
    }

    static synchronized void finish() {
        if (receivedAt < 0) return;
        Log.i(TAG, "attempt=" + attempt + " stage=finished_without_real_playing total_ms="
                + (SystemClock.elapsedRealtime() - receivedAt));
        clear();
    }

    private static void clear() {
        receivedAt = -1;
        initializedAt = -1;
    }
}
