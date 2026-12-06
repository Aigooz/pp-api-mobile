package com.ppapi.mobile;

import java.net.URI;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

final class UpdateRules {
    static final String REPOSITORY = "Aigooz/pp-api-mobile";
    static final String ASSET_NAME = "Pp-API-android.apk";
    static final long MAX_SIZE = 100L * 1024 * 1024;
    private static final String NUMBER = "(0|[1-9][0-9]*)";
    private static final Pattern VERSION = Pattern.compile("^" + NUMBER + "\\." + NUMBER + "\\." + NUMBER + "$");
    private static final Pattern TAG = Pattern.compile("^v" + NUMBER + "\\." + NUMBER + "\\." + NUMBER + "$");
    private static final Pattern DIGEST = Pattern.compile("sha256:[0-9a-f]{64}");
    private static final Set<String> DOWNLOAD_REDIRECT_HOSTS = new HashSet<String>(Arrays.asList(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com",
            "github-production-release-asset-2e65be.s3.amazonaws.com"
    ));

    private UpdateRules() {}

    static void validate(String tag, String version, String url, String digest, long size) {
        String expectedUrl = "https://github.com/" + REPOSITORY + "/releases/download/" + tag + "/" + ASSET_NAME;
        String expectedVersion = tag.startsWith("v") ? tag.substring(1) : "";
        if (!TAG.matcher(tag).matches() || !VERSION.matcher(version).matches() ||
                !expectedVersion.equals(version) || !expectedUrl.equals(url) ||
                !DIGEST.matcher(digest).matches() || size <= 0 || size > MAX_SIZE) {
            throw new IllegalArgumentException("更新包信息不完整或不可信");
        }
    }

    static int compareVersions(String first, String second) {
        if (first == null || !VERSION.matcher(first).matches()) {
            throw new IllegalArgumentException("版本号格式无效: " + first);
        }
        if (second == null || !VERSION.matcher(second).matches()) {
            throw new IllegalArgumentException("版本号格式无效: " + second);
        }
        String[] aa = first.split("\\."), bb = second.split("\\.");
        for (int i = 0; i < 3; i++) {
            int difference = compareNumber(aa[i], bb[i]);
            if (difference != 0) return difference;
        }
        return 0;
    }

    static void validateDownloadRedirect(String url) {
        if (url == null) throw new IllegalArgumentException("更新重定向地址为空");
        URI uri;
        try {
            uri = URI.create(url);
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("更新重定向地址无效", error);
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (!"https".equalsIgnoreCase(scheme)
                || host == null
                || uri.getUserInfo() != null
                || (uri.getPort() != -1 && uri.getPort() != 443)
                || uri.getRawFragment() != null
                || uri.getRawPath() == null
                || uri.getRawPath().isEmpty()
                || !DOWNLOAD_REDIRECT_HOSTS.contains(host.toLowerCase(Locale.US))) {
            throw new IllegalArgumentException("更新重定向地址不可信");
        }
    }

    private static int compareNumber(String first, String second) {
        if (first.length() != second.length()) return Integer.compare(first.length(), second.length());
        int difference = first.compareTo(second);
        if (difference == 0) return 0;
        return difference < 0 ? -1 : 1;
    }
}
