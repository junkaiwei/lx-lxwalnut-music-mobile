package com.guichaguri.trackplayer.service;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.SystemClock;
import android.view.KeyEvent;

import java.util.ArrayDeque;
import java.util.UUID;

import androidx.core.app.NotificationCompat;
import androidx.localbroadcastmanager.content.LocalBroadcastManager;
import androidx.media.session.MediaButtonReceiver;
import androidx.media3.common.util.UnstableApi;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.facebook.react.jstasks.HeadlessJsTaskConfig;
import com.guichaguri.trackplayer.R;

import javax.annotation.Nullable;

/**
 * @author Guichaguri
 */
@UnstableApi
public class MusicService extends HeadlessJsTaskService {

    public static final String CONTROL_INTENT = "com.guichaguri.trackplayer.control";
    public static final String CONTROL_EVENT = "track-player-control";
    public static final String COMMAND_EXTRA = "command";
    private static final Uri INTERNAL_ROUTE = Uri.parse("lx-playback://internal/" + UUID.randomUUID());

    public static Intent internalIntent(Context context) {
        return new Intent(context, MusicService.class).setData(INTERNAL_ROUTE);
    }
    private final ArrayDeque<String> pendingCommands = new ArrayDeque<>();
    private boolean started;
    private boolean controlStartup;
    private static boolean running;
    private static Runnable playbackStoppedListener;

    public static void setPlaybackStoppedListener(Runnable listener) {
        playbackStoppedListener = listener;
    }

    public static boolean isRunning() {
        return running;
    }

    MusicManager manager;
    Handler handler;

    @Nullable
    @Override
    protected HeadlessJsTaskConfig getTaskConfig(Intent intent) {
        WritableMap data = Arguments.createMap();
        data.putBoolean("externalControl", controlStartup);
        return new HeadlessJsTaskConfig("TrackPlayer", data, 0, true);
    }

    @Override
    public void onHeadlessJsTaskFinish(int taskId) {
        ColdPlaybackTrace.observe("headless_finish", "task_id=" + taskId);
        // The playback service remains alive after the JS startup task finishes.
    }

    public void emit(String event, Bundle data) {
        Intent intent = new Intent(Utils.EVENT_INTENT);

        intent.putExtra("event", event);
        if(data != null) intent.putExtra("data", data);

        LocalBroadcastManager.getInstance(this).sendBroadcast(intent);
    }

    private void ensureManager() {
        if (manager != null) return;
        handler = new Handler(getMainLooper());
        manager = new MusicManager(this);
    }

    public void destroy() {
        ColdPlaybackTrace.finish();
        pendingCommands.clear();
        controlStartup = false;
        started = false;
        boolean wasRunning = running;
        running = false;
        if (wasRunning && playbackStoppedListener != null) playbackStoppedListener.run();

        if (handler != null) handler.removeCallbacksAndMessages(null);
        if (manager != null) manager.destroy();
        manager = null;
        handler = null;
    }

    // While a media-key or widget startup is draining, keep controller commands ordered.
    public boolean handleSessionCommand(String command) {
        if (!started || !controlStartup) return false;
        pendingCommands.add(command);
        ColdPlaybackTrace.step("native_enqueued", "source=session command=" + command + " depth=" + pendingCommands.size());
        emit(CONTROL_EVENT, null);
        return true;
    }

    private String mediaCommand(KeyEvent key) {
        switch (key.getKeyCode()) {
            case KeyEvent.KEYCODE_MEDIA_PLAY: return "play";
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case KeyEvent.KEYCODE_HEADSETHOOK: return "toggle";
            case KeyEvent.KEYCODE_MEDIA_PAUSE: return "pause";
            case KeyEvent.KEYCODE_MEDIA_STOP: return "stop";
            case KeyEvent.KEYCODE_MEDIA_NEXT: return "next";
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS: return "previous";
            default: return null;
        }
    }

    public WritableArray takePendingCommands() {
        WritableArray commands = Arguments.createArray();
        ColdPlaybackTrace.step("native_dequeued", "count=" + pendingCommands.size());
        while (!pendingCommands.isEmpty()) commands.pushString(pendingCommands.remove());
        return commands;
    }

    public boolean finishControlStartup(boolean keepService) {
        ColdPlaybackTrace.step("native_finish", "keep=" + keepService + " pending=" + pendingCommands.size());
        if (!controlStartup || !pendingCommands.isEmpty()) return false;
        ColdPlaybackTrace.finish();
        controlStartup = false;
        if (!keepService) {
            stopForeground(true);
            stopSelf();
        }
        return !keepService;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        String action = intent.getAction();
        if (Utils.CONNECT_INTENT.equals(action) && INTERNAL_ROUTE.equals(intent.getData())) {
            return manager == null ? null : new MusicBinder(this, manager);
        }
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        long receivedAt = SystemClock.elapsedRealtime();
        String action = intent == null ? null : intent.getAction();
        boolean media = Intent.ACTION_MEDIA_BUTTON.equals(action);
        if (!media && (intent == null || !INTERNAL_ROUTE.equals(intent.getData()))) {
            if (!started) stopSelf(startId);
            return START_NOT_STICKY;
        }
        boolean widget = CONTROL_INTENT.equals(action);
        if (!started) showStartupNotification();
        String command = null;
        if (media) {
            KeyEvent key = intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
            ColdPlaybackTrace.input(receivedAt, key == null ? "missing_key" :
                    "action=" + key.getAction() + " code=" + key.getKeyCode() + " repeat=" + key.getRepeatCount()
                    + " started=" + started);
            if (key == null || key.getAction() != KeyEvent.ACTION_DOWN || key.getRepeatCount() != 0) {
                ColdPlaybackTrace.input(receivedAt, "ignored=not_first_key_down");
                if (!started) stopSelf(startId);
                return START_NOT_STICKY;
            }
            if (started && !controlStartup && manager.getMetadata().getSession().isActive()) {
                // The live session owns this intent. Never replay it through the queue.
                ColdPlaybackTrace.input(receivedAt, "routed=active_session");
                MediaButtonReceiver.handleIntent(manager.getMetadata().getSession(), intent);
                return START_NOT_STICKY;
            }
            command = mediaCommand(key);
        } else if (widget) {
            command = intent.getStringExtra(COMMAND_EXTRA);
        }
        if (media || widget) {
            if (command == null || (!started && ("pause".equals(command) || "stop".equals(command)))) {
                if (media) ColdPlaybackTrace.input(receivedAt, "ignored=unsupported_or_idle_pause command=" + command);
                if (!started) stopSelf(startId);
                return START_NOT_STICKY;
            }
            String source = media ? "media_button" : "widget";
            if (!started) ColdPlaybackTrace.received(receivedAt, source);
            pendingCommands.add(command);
            ColdPlaybackTrace.step("native_enqueued", "source=" + source + " command=" + command
                    + " depth=" + pendingCommands.size());
        }

        if (!started) {
            controlStartup = media || widget;
            ensureManager();
            started = true;
            running = true;
            ColdPlaybackTrace.step("headless_start", "external=" + controlStartup);
            super.onStartCommand(intent, flags, startId);
        } else if (!media && !widget) {
            // A foreground initialization joining a cold start now owns the service.
            controlStartup = false;
        } else {
            emit(CONTROL_EVENT, null);
        }
        return START_NOT_STICKY;
    }

    private void showStartupNotification() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            String channel = Utils.getNotificationChannel(this);
            startForeground(1, new NotificationCompat.Builder(this, channel)
                    .setSmallIcon(R.drawable.play)
                    .setContentTitle(getApplicationInfo().loadLabel(getPackageManager()))
                    .setOnlyAlertOnce(true)
                    .setSilent(true)
                    .build());
        }
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        destroy();
        stopForeground(true);
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        ColdPlaybackTrace.widgetLifecycle("task_removed_enter", "service_started=" + started);
        super.onTaskRemoved(rootIntent);

        if (manager == null || manager.shouldStopWithApp()) {
            if (manager != null && manager.getPlayback() != null) {
                manager.getPlayback().stop();
            }
            destroy();
            stopForeground(true);
            stopSelf();
        }
    }
}
