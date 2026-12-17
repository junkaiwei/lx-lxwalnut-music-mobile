package com.lxwalnut.music.mobile;

import android.content.Context;
import android.util.Log;
import com.facebook.react.modules.network.NetworkingModule;
import com.facebook.react.modules.network.OkHttpClientProvider;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.List;

import okhttp3.Cache;
import okhttp3.Interceptor;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONObject;

final class QqWireTrace {
  private static final String TAG = "LXX_QQ_WIRE";
  private static final long MAX_JSON = 65536L;
  private static final String MARKER = "X-Lxx-Qq-Wire-Diagnostic";

  private QqWireTrace() {}

  static void install(Context context) {
    // RN fetch normally has a 10 MiB cache; RNFetchBlob's shared client has none.
    Cache fetchCache = new Cache(new File(context.getCacheDir(), "http-cache"), 10 * 1024 * 1024L);
    NetworkingModule.setCustomClientBuilder(builder -> builder.cache(fetchCache));
    OkHttpClientProvider.setOkHttpClientFactory(() -> OkHttpClientProvider.createClientBuilder()
        .addInterceptor(QqWireTrace::application)
        .addNetworkInterceptor(QqWireTrace::network)
        .build());
    Log.i(TAG, "probe_enabled");
  }

  private static boolean qqEndpoint(Request request) {
    String path = request.url().encodedPath();
    return "POST".equals(request.method()) && request.url().isHttps()
        && request.url().port() == 443 && "u.y.qq.com".equals(request.url().host())
        && ("/cgi-bin/musicu.fcg".equals(path) || "/cgi-bin/musics.fcg".equals(path));
  }

  private static Trace inspect(Request request) {
    String marker = request.header(MARKER);
    if (marker == null || marker.length() > 240) return null;
    String[] f = marker.split("\\|", -1);
    if (f.length != 9 || !f[0].matches("[0-9]{1,12}") || !allowed(f[1], f[2])
        || !f[3].matches("[-]|[0-9a-f]{12}") || !f[4].matches("[-]|[0-9a-f]{12}")
        || !f[5].matches("[-]|[0-9]{1,10}") || !f[6].matches("[-]|[0-9]{1,10}")
        || !f[7].matches("[-]|[0-9]{1,10}") || !f[8].matches("number|string|none")) return null;
    return new Trace(f[0], f[2], "url=" + request.url().encodedPath()
        + " authst=" + f[3] + " body_musickey=" + f[4] + " ct=" + f[5]
        + " cv=" + f[6] + " login_type=" + f[7] + " uin_type=" + f[8]);
  }

  private static boolean allowed(String module, String method) {
    switch (module) {
      case "QQConnectLogin.LoginServer":
        return "QQLogin".equals(method);
      case "music.UserInfo.userInfoServer":
        return "GetLoginUserInfo".equals(method);
      case "music.musicasset.PlaylistBaseWrite":
        return "AddPlaylist".equals(method) || "DelPlaylist".equals(method);
      case "music.musicasset.PlaylistDetailWrite":
        return "AddSonglist".equals(method) || "DelSonglist".equals(method);
      case "music.musicasset.PlaylistFavWrite":
        return "FavPlaylist".equals(method) || "CancelFavPlaylist".equals(method);
      case "music.musicasset.PlaylistBaseRead":
        return "GetPlaylistByUin".equals(method);
      case "music.srfDissInfo.DissInfo":
        return "CgiGetDiss".equals(method);
      default:
        return false;
    }
  }

  private static Response application(Interceptor.Chain chain) throws IOException {
    Request request = chain.request();
    if (!qqEndpoint(request)) return chain.proceed(request);
    Trace trace = inspect(request);
    if (trace == null) return chain.proceed(request);
    log(trace, "prepared", trace.bodyInfo + " " + cookies(request.headers("Cookie"), false));
    Response response = chain.proceed(request);
    try (okhttp3.ResponseBody copy = response.peekBody(MAX_JSON)) {
      JSONObject json = new JSONObject(copy.string());
      JSONObject call = json.optJSONObject("req_0");
      JSONObject data = call == null ? null : call.optJSONObject("data");
      log(trace, "result", "http=" + response.code() + " outer=" + number(json, "code")
          + " inner=" + number(call, "code") + " ret=" + number(data, "retCode")
          + " profile=" + (data != null && data.optJSONObject("info") != null));
    } catch (Exception ignored) {
      log(trace, "result", "http=" + response.code() + " json=unavailable");
    }
    return response;
  }

  private static Response network(Interceptor.Chain chain) throws IOException {
    Request request = chain.request();
    if (request.header(MARKER) == null) return chain.proceed(request);
    Request clean = request.newBuilder().removeHeader(MARKER).build();
    Trace trace = qqEndpoint(request) ? inspect(request) : null;
    if (trace == null) return chain.proceed(clean);
    log(trace, "sent", cookies(clean.headers("Cookie"), false));
    try {
      Response response = chain.proceed(clean);
      log(trace, "headers", "http=" + response.code() + " " + cookies(response.headers("Set-Cookie"), true));
      return response;
    } catch (IOException error) {
      log(trace, "network_error", "type=" + error.getClass().getSimpleName());
      throw error;
    }
  }

  // Never print raw header values, names outside this allowlist, IDs, or URL queries.
  static String cookies(List<String> headers, boolean setCookie) {
    StringBuilder key = new StringBuilder();
    StringBuilder alias = new StringBuilder();
    int fields = 0;
    for (String header : headers) {
      for (String field : header.split(";", setCookie ? 2 : 0)) {
        int separator = field.indexOf('=');
        if (separator > 0) {
          fields++;
          String name = field.substring(0, separator).trim();
          if ("qqmusic_key".equalsIgnoreCase(name)) appendFingerprint(key, field.substring(separator + 1).trim());
          if ("qm_keyst".equalsIgnoreCase(name)) appendFingerprint(alias, field.substring(separator + 1).trim());
        }
        if (setCookie) break;
      }
    }
    return "header_count=" + headers.size() + " fields=" + fields
        + " qqmusic_key=" + (key.length() == 0 ? "-" : key.toString())
        + " qm_keyst=" + (alias.length() == 0 ? "-" : alias.toString());
  }

  private static void appendFingerprint(StringBuilder out, String value) {
    if (out.length() >= 51) return;
    if (out.length() > 0) out.append(',');
    out.append(fingerprint(value));
  }

  private static String fingerprint(String value) {
    if (value.isEmpty()) return "-";
    try {
      byte[] digest = MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
      StringBuilder hex = new StringBuilder(12);
      for (int i = 0; i < 6; i++) {
        hex.append(Character.forDigit((digest[i] >>> 4) & 15, 16));
        hex.append(Character.forDigit(digest[i] & 15, 16));
      }
      return hex.toString();
    } catch (NoSuchAlgorithmException impossible) {
      return "-";
    }
  }

  private static String number(JSONObject json, String name) {
    Object value = json == null ? null : json.opt(name);
    return value instanceof Number ? Long.toString(((Number) value).longValue()) : "-";
  }

  private static void log(Trace trace, String stage, String fields) {
    Log.i(TAG, "id=" + trace.id + " method=" + trace.method + " stage=" + stage + " " + fields);
  }

  private static final class Trace {
    final String id;
    final String method;
    final String bodyInfo;
    Trace(String id, String method, String bodyInfo) {
      this.id = id;
      this.method = method;
      this.bodyInfo = bodyInfo;
    }
  }
}
