package com.ppapi.mobile;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Streams a release asset to disk.
 *
 * <p>The transfer is driven by the app instead of DownloadManager so a slow
 * connection cannot be cancelled by an inactivity policy we do not control.
 * Reads have a generous inactivity window (not a whole-request deadline), the
 * partial file is kept between attempts, and each retry continues with a Range
 * request instead of starting over.
 */
final class UpdateDownloader {
    interface Progress {
        /** @param attempt 1 for the first pass; larger values mean a resumed retry. */
        void onProgress(long downloaded, long total, long bytesPerSecond, int attempt);
    }

    static final class Cancelled extends IOException {
        Cancelled() { super("已取消下载"); }
    }

    private static final class PermanentFailure extends IOException {
        PermanentFailure(String message) { super(message); }
    }

    private static final class ContentRange {
        final long start;
        final long end;
        final long total;

        ContentRange(long start, long end, long total) {
            this.start = start;
            this.end = end;
            this.total = total;
        }
    }

    private static final int CONNECT_TIMEOUT = 30000;
    /** Time allowed between two reads. Slow links are fine; a dead socket is not. */
    private static final int READ_TIMEOUT = 120000;
    private static final int MAX_ATTEMPTS = 8;
    private static final long RETRY_BUDGET_MS = 12L * 60L * 1000L;
    private static final int MAX_REDIRECTS = 5;
    private static final int BUFFER = 64 * 1024;
    private static final int RECORD_LIMIT = 4096;
    private static final long PROGRESS_INTERVAL = 200L;
    private static final Pattern CONTENT_RANGE = Pattern.compile("^bytes (\\d+)-(\\d+)/(\\d+)$");

    private UpdateDownloader() {}

    static File partFile(File target) { return new File(target.getPath() + UpdateClient.PART_SUFFIX); }

    private static File recordFile(File part) { return new File(part.getPath() + ".meta"); }

    static void run(File target, JSONObject release, AtomicBoolean cancel, Progress progress) throws Exception {
        if (target == null || release == null || cancel == null || progress == null) {
            throw new IllegalArgumentException("下载参数不完整");
        }
        UpdateRules.validate(release.optString("tag", ""), release.optString("version", ""),
                release.optString("url", ""), release.optString("digest", ""),
                release.optLong("size", 0));
        String url = release.getString("url");
        long expected = release.getLong("size");
        File part = partFile(target);
        File record = recordFile(part);
        File parent = part.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IOException("下载目录不可用");

        final AtomicBoolean watching = new AtomicBoolean(false);
        final AtomicReference<HttpURLConnection> activeConnection = new AtomicReference<HttpURLConnection>();
        final Thread worker = Thread.currentThread();
        Thread watchdog = startCancellationWatchdog(worker, cancel, activeConnection, watching);
        long deadline = System.currentTimeMillis() + RETRY_BUDGET_MS;
        Exception last = null;
        try {
            for (int attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                if (!isActive(worker, cancel)) throw new Cancelled();
                if (System.currentTimeMillis() >= deadline) break;
                preparePart(part, record, release, expected);
                long already = part.isFile() ? part.length() : 0;
                if (already > expected) {
                    resetPart(part, "无法清理临时文件");
                    preparePart(part, record, release, expected);
                    already = 0;
                }
                if (already == expected && expected > 0) {
                    finish(part, target, record);
                    progress.onProgress(expected, expected, 0, attempt);
                    return;
                }
                progress.onProgress(already, expected, 0, attempt);
                try {
                    transfer(url, part, expected, cancel, progress, attempt, activeConnection);
                    if (part.length() != expected) throw new IOException("连接提前结束");
                    finish(part, target, record);
                    progress.onProgress(expected, expected, 0, attempt);
                    return;
                } catch (PermanentFailure permanent) {
                    throw permanent;
                } catch (Cancelled cancelled) {
                    throw cancelled;
                } catch (Exception error) {
                    last = error;
                    if (!isActive(worker, cancel)) throw new Cancelled();
                    if (attempt == MAX_ATTEMPTS) break;
                    long remaining = deadline - System.currentTimeMillis();
                    if (remaining <= 0) break;
                    long wait = Math.min(20000L, 1500L * (1L << Math.min(4, attempt - 1)));
                    try {
                        Thread.sleep(Math.min(wait, remaining));
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new Cancelled();
                    }
                    progress.onProgress(part.isFile() ? part.length() : 0, expected, 0, attempt + 1);
                }
            }
            throw new IOException("下载失败：" + (last == null ? "下载超时" : String.valueOf(last.getMessage())), last);
        } finally {
            watching.set(true);
            watchdog.interrupt();
            HttpURLConnection connection = activeConnection.getAndSet(null);
            if (connection != null) {
                try { connection.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private static Thread startCancellationWatchdog(final Thread worker, final AtomicBoolean cancel,
                                                     final AtomicReference<HttpURLConnection> activeConnection,
                                                     final AtomicBoolean watching) {
        Thread watchdog = new Thread(new Runnable() {
            @Override public void run() {
                while (!watching.get()) {
                    if (cancel.get() || worker.isInterrupted()) {
                        HttpURLConnection connection = activeConnection.get();
                        if (connection != null) {
                            try { connection.disconnect(); } catch (Exception ignored) {}
                            return;
                        }
                    }
                    try {
                        Thread.sleep(100L);
                    } catch (InterruptedException interrupted) {
                        return;
                    }
                }
            }
        }, "ppapi-update-cancel-watch");
        watchdog.setDaemon(true);
        watchdog.start();
        return watchdog;
    }

    private static boolean isActive(Thread worker, AtomicBoolean cancel) {
        return !cancel.get() && !worker.isInterrupted();
    }

    private static void preparePart(File part, File record, JSONObject release, long expected) throws Exception {
        if (part.exists() && !part.isFile()) throw new IOException("临时下载路径不可用");
        if (record.exists() && !record.isFile()) throw new IOException("下载记录路径不可用");
        boolean partExists = part.isFile();
        if (partExists) {
            boolean matches = record.isFile() && matchesRecord(record, release, expected);
            if (!matches || part.length() > expected) {
                deleteRequired(part);
                if (record.isFile()) deleteRequired(record);
                partExists = false;
            }
        }
        if (!partExists && record.isFile()) deleteRequired(record);
        if (!record.isFile()) writeRecord(record, release);
    }

    private static boolean matchesRecord(File record, JSONObject release, long expected) {
        try {
            if (record.length() <= 0 || record.length() > RECORD_LIMIT) return false;
            JSONObject stored = new JSONObject(readSmallText(record));
            return stored.optString("tag", "").equals(release.optString("tag", "")) &&
                    stored.optString("version", "").equals(release.optString("version", "")) &&
                    stored.optString("url", "").equals(release.optString("url", "")) &&
                    stored.optString("digest", "").equals(release.optString("digest", "")) &&
                    stored.optLong("size", -1) == expected;
        } catch (Exception ignored) {
            return false;
        }
    }

    private static void writeRecord(File record, JSONObject release) throws Exception {
        JSONObject stored = new JSONObject()
                .put("tag", release.getString("tag"))
                .put("version", release.getString("version"))
                .put("url", release.getString("url"))
                .put("digest", release.getString("digest"))
                .put("size", release.getLong("size"));
        File temporary = new File(record.getPath() + ".tmp");
        if (temporary.isFile() && !temporary.delete()) throw new IOException("无法清理下载记录");
        try (FileOutputStream out = new FileOutputStream(temporary)) {
            out.write(stored.toString().getBytes(StandardCharsets.UTF_8));
            out.flush();
            out.getFD().sync();
        } catch (Exception error) {
            temporary.delete();
            throw error;
        }
        if (record.isFile() && !record.delete()) throw new IOException("无法更新下载记录");
        if (!temporary.renameTo(record)) {
            temporary.delete();
            throw new IOException("无法保存下载记录");
        }
    }

    private static String readSmallText(File file) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (InputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[256];
            int count;
            while ((count = in.read(buffer)) != -1) {
                if (out.size() + count > RECORD_LIMIT) throw new IOException("下载记录过大");
                out.write(buffer, 0, count);
            }
        }
        return out.toString("UTF-8");
    }

    private static void finish(File part, File target, File record) throws IOException {
        if (target.exists() && (!target.isFile() || !target.delete())) throw new IOException("无法覆盖旧安装包");
        if (!part.renameTo(target)) throw new IOException("无法保存安装包");
        if (record.isFile()) record.delete();
    }

    private static void resetPart(File part, String message) throws IOException {
        if (part.isFile() && !part.delete()) throw new IOException(message);
    }

    private static void deleteRequired(File file) throws IOException {
        if (file.exists() && !file.delete()) throw new IOException("无法清理下载临时文件");
    }

    private static void transfer(String url, File part, long expected, AtomicBoolean cancel,
                                 Progress progress, int attempt,
                                 AtomicReference<HttpURLConnection> activeConnection) throws Exception {
        long already = part.isFile() ? part.length() : 0;
        URL current = new URL(url);
        HttpURLConnection connection = null;
        try {
            for (int redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
                if (cancel.get() || Thread.currentThread().isInterrupted()) throw new Cancelled();
                connection = (HttpURLConnection) current.openConnection();
                configure(connection, already);
                activeConnection.set(connection);
                int status = connection.getResponseCode();
                if (isRedirect(status)) {
                    String location = connection.getHeaderField("Location");
                    if (location == null || location.trim().isEmpty()) {
                        throw new PermanentFailure("更新源重定向缺少地址");
                    }
                    if (redirects == MAX_REDIRECTS) throw new PermanentFailure("更新源重定向次数过多");
                    URL next;
                    try {
                        next = new URL(current, location.trim());
                    } catch (Exception error) {
                        throw new PermanentFailure("更新源重定向地址无效");
                    }
                    UpdateRules.validateDownloadRedirect(next.toString());
                    activeConnection.compareAndSet(connection, null);
                    connection.disconnect();
                    connection = null;
                    current = next;
                    continue;
                }
                consume(connection, status, part, expected, already, cancel, progress, attempt);
                return;
            }
            throw new PermanentFailure("更新源重定向次数过多");
        } finally {
            activeConnection.compareAndSet(connection, null);
            if (connection != null) {
                try { connection.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private static void configure(HttpURLConnection connection, long already) throws IOException {
        connection.setRequestMethod("GET");
        connection.setConnectTimeout(CONNECT_TIMEOUT);
        connection.setReadTimeout(READ_TIMEOUT);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        // Identity keeps byte offsets stable for Range, and the length comparable to the asset size.
        connection.setRequestProperty("Accept-Encoding", "identity");
        connection.setRequestProperty("User-Agent", "PpAPI-Android-Updater");
        if (already > 0) connection.setRequestProperty("Range", "bytes=" + already + "-");
    }

    private static boolean isRedirect(int status) {
        return status == 301 || status == 302 || status == 303 || status == 307 || status == 308;
    }

    private static void consume(HttpURLConnection connection, int status, File part, long expected,
                                long already, AtomicBoolean cancel, Progress progress, int attempt) throws Exception {
        if (status == 416) {
            if (already == expected) return;
            if (already <= 0) throw new PermanentFailure("更新源拒绝了下载请求");
            resetPart(part, "无法重置续传文件");
            throw new IOException("续传位置失效，正在从头重试");
        }
        if (status != 200 && status != 206) {
            String message = "更新源返回 " + status;
            if ((status >= 300 && status < 400) ||
                    (status >= 400 && status < 500 && status != 408 && status != 425 && status != 429)) {
                throw new PermanentFailure(message);
            }
            throw new IOException(message);
        }

        long start;
        if (status == 200) {
            start = 0;
            long declared = contentLength(connection);
            if (declared >= 0 && declared != expected) {
                throw new PermanentFailure("更新源返回的大小与发布信息不一致");
            }
        } else {
            ContentRange range = parseContentRange(connection.getHeaderField("Content-Range"));
            if (range == null || range.start != already || range.end < range.start ||
                    range.end >= expected || range.total != expected) {
                resetPart(part, "无法重置不匹配的续传文件");
                throw new IOException("续传响应与下载记录不匹配，正在从头重试");
            }
            long declared = contentLength(connection);
            if (declared >= 0 && declared != range.end - range.start + 1) {
                throw new IOException("续传响应长度不匹配");
            }
            start = range.start;
        }

        long done = start;
        long windowStart = System.currentTimeMillis();
        long windowBytes = 0;
        long lastReport = 0L;
        try (InputStream raw = new BufferedInputStream(connection.getInputStream(), BUFFER);
             FileOutputStream out = new FileOutputStream(part, start > 0)) {
            byte[] buffer = new byte[BUFFER];
            int count;
            while ((count = raw.read(buffer)) != -1) {
                if (cancel.get() || Thread.currentThread().isInterrupted()) throw new Cancelled();
                if (done + count > expected) throw new IOException("下载数据超过预期大小");
                out.write(buffer, 0, count);
                done += count;
                windowBytes += count;
                long now = System.currentTimeMillis();
                if (now - lastReport >= PROGRESS_INTERVAL) {
                    lastReport = now;
                    long span = now - windowStart;
                    long speed = span > 0 ? windowBytes * 1000L / span : 0;
                    if (span >= 2000) { windowStart = now; windowBytes = 0; }
                    progress.onProgress(done, expected, speed, attempt);
                }
            }
            out.flush();
        }
        progress.onProgress(done, expected, 0, attempt);
    }

    private static long contentLength(HttpURLConnection connection) {
        String value = connection.getHeaderField("Content-Length");
        if (value == null) return -1;
        try {
            return Long.parseLong(value.trim());
        } catch (NumberFormatException ignored) {
            return -1;
        }
    }

    private static ContentRange parseContentRange(String value) {
        if (value == null) return null;
        Matcher matcher = CONTENT_RANGE.matcher(value.trim());
        if (!matcher.matches()) return null;
        try {
            return new ContentRange(Long.parseLong(matcher.group(1)),
                    Long.parseLong(matcher.group(2)), Long.parseLong(matcher.group(3)));
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    static String humanSize(long bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return String.format(Locale.US, "%.0f KB", bytes / 1024.0);
        return String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0));
    }
}
