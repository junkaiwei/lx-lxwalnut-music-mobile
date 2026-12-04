package com.lxwalnut.music.mobile.testing;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.graphics.Bitmap;
import android.media.MediaMetadata;
import android.media.session.MediaController;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.Uri;
import android.os.Bundle;
import android.os.IBinder;
import android.os.SystemClock;

import com.facebook.react.bridge.PromiseImpl;
import com.guichaguri.trackplayer.service.MusicBinder;
import com.guichaguri.trackplayer.service.MusicService;
import com.guichaguri.trackplayer.service.Utils;
import com.guichaguri.trackplayer.service.models.NowPlayingMetadata;
import com.guichaguri.trackplayer.service.models.Track;
import com.guichaguri.trackplayer.service.player.ExoPlayback;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

public final class MediaPlaybackSmoke extends Instrumentation {
    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        int code = Activity.RESULT_CANCELED;
        try {
            verifyPlayer();
            code = Activity.RESULT_OK;
            result.putString("stream", "\nMediaPlaybackSmoke: PASS\n");
        } catch (Throwable failure) {
            result.putString("stream", "\nMediaPlaybackSmoke: FAIL\n" + android.util.Log.getStackTraceString(failure));
        }
        finish(code, result);
    }

    private void verifyPlayer() throws Exception {
        Context context = getTargetContext();
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivitySync(launch);
        runOnMainSync(() -> context.startForegroundService(new Intent(context, MusicService.class)));
        await("TrackPlayer started", MusicService::isRunning);

        CountDownLatch bound = new CountDownLatch(1);
        MusicBinder[] binders = new MusicBinder[1];
        ServiceConnection connection = new ServiceConnection() {
            @Override public void onServiceConnected(ComponentName name, IBinder service) {
                binders[0] = (MusicBinder) service;
                bound.countDown();
            }
            @Override public void onServiceDisconnected(ComponentName name) {}
        };
        Intent connectionIntent = new Intent(context, MusicService.class).setAction(Utils.CONNECT_INTENT);
        check(context.bindService(connectionIntent, connection, 0), "could not bind TrackPlayer");
        try {
            check(bound.await(10, TimeUnit.SECONDS), "TrackPlayer binder timeout");
            MusicBinder binder = binders[0];
            MediaSession.Token token = binder.getPlatformSessionToken();
            File wave = createWave(context);
            File artwork = new File(context.getCacheDir(), "media-session-smoke.png");
            try (FileOutputStream out = new FileOutputStream(artwork)) {
                Bitmap bitmap = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888);
                bitmap.eraseColor(0xff2255aa);
                check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, out), "cover fixture write failed");
            }
            Bundle track = new Bundle();
            track.putString("id", "smoke__//queue__//private-url-not-for-session");
            track.putString("musicId", "smoke-track");
            track.putString("url", Uri.fromFile(wave).toString());
            track.putString("title", "Smoke Test Song");
            track.putString("artist", "Smoke Test Artist");
            track.putString("album", "Smoke Test Album");
            track.putString("artwork", Uri.fromFile(artwork).toString());

            runOnMainSync(() -> {
                Bundle playbackOptions = new Bundle();
                playbackOptions.putBoolean("autoUpdateMetadata", false);
                binder.setupPlayer(playbackOptions, new PromiseImpl(args -> {},
                    args -> { throw new AssertionError("TrackPlayer setup failed"); }));
                ExoPlayback player = binder.getPlayback();
                check(player.getQueue().isEmpty(), "fixture requires a clean install");
                player.add(new Track(context, track, binder.getRatingType()), 0, new PromiseImpl(
                    args -> {}, args -> { throw new AssertionError("Native TrackPlayer rejected the WAV fixture"); }
                ));
                player.play();
            });

            MediaController controller = new MediaController(context, token);
            Bundle options = new Bundle();
            java.util.ArrayList<Integer> caps = new java.util.ArrayList<>();
            for (long action : new long[]{PlaybackState.ACTION_PLAY, PlaybackState.ACTION_PAUSE, PlaybackState.ACTION_SEEK_TO,
                    PlaybackState.ACTION_SKIP_TO_PREVIOUS, PlaybackState.ACTION_SKIP_TO_NEXT}) caps.add((int) action);
            options.putIntegerArrayList("capabilities", caps);
            runOnMainSync(() -> {
                binder.updateOptions(options);
                binder.updateNowPlayingMetadata(new NowPlayingMetadata(context, track, binder.getRatingType()),
                        true, "Separate lyric line", "Separate notification text");
            });

            // A loaded Exo timeline must not fill in duration absent from the JS payload.
            awaitNativeState(binder, PlaybackState.STATE_PLAYING, "WAV playback");
            await("WAV timeline duration", () -> {
                long[] duration = new long[1];
                runOnMainSync(() -> duration[0] = binder.getPlayback().getDuration());
                return duration[0] == 40000L;
            });
            await("initial song metadata without automatic duration", () -> {
                MediaMetadata metadata = controller.getMetadata();
                return metadata != null && "smoke-track".equals(metadata.getString(MediaMetadata.METADATA_KEY_MEDIA_ID))
                        && metadata.getLong(MediaMetadata.METADATA_KEY_DURATION) == 0L;
            });
            Bundle playbackMetadata = new Bundle(track);
            playbackMetadata.putDouble("duration", 40d);
            runOnMainSync(() -> {
                binder.updateNowPlayingMetadata(new NowPlayingMetadata(context, playbackMetadata, binder.getRatingType()),
                        true, "Separate lyric line", "Separate notification text");
                binder.updateNowPlayingTitles(0, "Updated lyric", "Smoke Test Artist", "Smoke Test Album");
            });
            await("retained display title, cover and real duration", () -> {
                MediaMetadata metadata = controller.getMetadata();
                return metadata != null && metadata.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART) != null
                        && metadata.getLong(MediaMetadata.METADATA_KEY_DURATION) == 40000L
                        && "Smoke Test Song".equals(metadata.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE))
                        && "smoke-track".equals(metadata.getString(MediaMetadata.METADATA_KEY_MEDIA_ID))
                        && "Updated lyric".equals(metadata.getString(MediaMetadata.METADATA_KEY_TITLE));
            });

            long enabled = controller.getPlaybackState().getActions();
            check((enabled & PlaybackState.ACTION_SKIP_TO_NEXT) != 0, "TrackPlayer next unavailable");
            check((enabled & PlaybackState.ACTION_SKIP_TO_PREVIOUS) != 0, "TrackPlayer previous unavailable");
            check((enabled & PlaybackState.ACTION_SEEK_TO) != 0, "TrackPlayer seek unavailable");
            runOnMainSync(() -> binder.getPlayback().pause());
            awaitNativeState(binder, PlaybackState.STATE_PAUSED, "native player paused");
            runOnMainSync(() -> binder.updateNowPlayingTitles(0, "Smoke Test Song", "Smoke Test Artist", "Smoke Test Album"));
            check(controller.getPlaybackState().getState() == PlaybackState.STATE_PAUSED, "pause did not reach platform session");
            check(controller.getMetadata().getLong(MediaMetadata.METADATA_KEY_DURATION) == 40000L,
                    "pause reverted duration");
            runOnMainSync(() -> binder.getPlayback().play());
            awaitNativeState(binder, PlaybackState.STATE_PLAYING, "native player resumed");
            runOnMainSync(() -> binder.updateNowPlayingTitles(0, "Smoke Test Song", "Smoke Test Artist", "Smoke Test Album"));
            check(controller.getPlaybackState().getState() == PlaybackState.STATE_PLAYING, "resume did not reach platform session");
            check("Smoke Test Song".equals(controller.getMetadata().getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE)),
                    "resume reverted current song display");


            // Use the same WAV as a restore-only source so the native timeline reports a
            // measurable length, and check that it never gets published as the song length.
            Bundle restore = new Bundle(track);
            restore.putString("id", "smoke__//fixture__//default//restorePlay");
            restore.putString("musicId", "restore-track");
            restore.putString("title", "Saved Song");
            runOnMainSync(() -> {
                ExoPlayback player = binder.getPlayback();
                player.pause();
                player.add(new Track(context, restore, binder.getRatingType()), 0,
                        new PromiseImpl(args -> {}, args -> { throw new AssertionError("restore fixture rejected"); }));
                player.skip(0, new PromiseImpl(args -> {}, args -> { throw new AssertionError("restore skip failed"); }));
            });
            await("restore-only native timeline", () -> {
                boolean[] matches = new boolean[1];
                runOnMainSync(() -> {
                    ExoPlayback player = binder.getPlayback();
                    Track current = player.getCurrentTrack();
                    matches[0] = current != null && "restore-track".equals(current.originalItem.getString("musicId"))
                            && player.getDuration() == 40000L && player.getState() != PlaybackState.STATE_PLAYING;
                });
                return matches[0];
            });
            runOnMainSync(() -> {
                binder.updateNowPlayingMetadata(new NowPlayingMetadata(context, restore, binder.getRatingType()),
                        false, "Saved Song", "Smoke Test Artist");
                binder.updateNowPlayingTitles(0, "Saved Song", "Smoke Test Artist", "Smoke Test Album");
            });
            await("restore title without silent asset duration", () -> {
                MediaMetadata info = controller.getMetadata();
                return info != null && "Saved Song".equals(info.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE))
                        && info.getLong(MediaMetadata.METADATA_KEY_DURATION) == 0;
            });
            runOnMainSync(() -> {
                ExoPlayback player = binder.getPlayback();
                player.skip(1, new PromiseImpl(args -> {}, args -> { throw new AssertionError("real track skip failed"); }));
                player.play();
            });
            awaitNativeState(binder, PlaybackState.STATE_PLAYING, "real track after restore");
            runOnMainSync(() -> binder.updateNowPlayingMetadata(
                    new NowPlayingMetadata(context, playbackMetadata, binder.getRatingType()),
                    true, "Smoke Test Song", "Smoke Test Artist"));
            await("real track gets explicit duration after restore", () -> {
                MediaMetadata info = controller.getMetadata();
                return info != null && "smoke-track".equals(info.getString(MediaMetadata.METADATA_KEY_MEDIA_ID))
                        && info.getLong(MediaMetadata.METADATA_KEY_DURATION) == 40000L;
            });
        } finally {
            context.unbindService(connection);
        }
    }

    private void awaitNativeState(MusicBinder binder, int expected, String label) {
        await(label, () -> {
            int[] state = new int[1];
            runOnMainSync(() -> state[0] = binder.getPlayback().getState());
            return state[0] == expected;
        });
    }

    private static File createWave(Context context) throws Exception {
        int sampleRate = 8000;
        int pcmSize = sampleRate * 40 * 2;
        ByteBuffer wav = ByteBuffer.allocate(44 + pcmSize).order(ByteOrder.LITTLE_ENDIAN);
        wav.put("RIFF".getBytes(StandardCharsets.US_ASCII)).putInt(36 + pcmSize);
        wav.put("WAVEfmt ".getBytes(StandardCharsets.US_ASCII)).putInt(16).putShort((short) 1).putShort((short) 1);
        wav.putInt(sampleRate).putInt(sampleRate * 2).putShort((short) 2).putShort((short) 16);
        wav.put("data".getBytes(StandardCharsets.US_ASCII)).putInt(pcmSize);
        File file = new File(context.getCacheDir(), "media-session-smoke.wav");
        try (FileOutputStream out = new FileOutputStream(file)) { out.write(wav.array()); }
        return file;
    }

    private static void await(String label, BooleanSupplier condition) {
        long deadline = SystemClock.elapsedRealtime() + 12000L;
        do {
            if (condition.getAsBoolean()) return;
            SystemClock.sleep(100);
        } while (SystemClock.elapsedRealtime() < deadline);
        throw new AssertionError("timed out: " + label);
    }

    private static void check(boolean passed, String message) {
        if (!passed) throw new AssertionError(message);
    }
}
