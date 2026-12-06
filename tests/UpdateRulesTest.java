package com.ppapi.mobile;

public final class UpdateRulesTest {
    private static final String HASH = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    private static final String URL = "https://github.com/Aigooz/pp-api-mobile/releases/download/v1.2.3/Pp-API-android.apk";

    private static void require(boolean value) {
        if (!value) throw new AssertionError();
    }

    private static void invalid(String tag, String version, String url, String digest, long size) {
        try {
            UpdateRules.validate(tag, version, url, digest, size);
            throw new AssertionError("invalid update accepted");
        } catch (IllegalArgumentException expected) {}
    }

    private static void valid(String tag, String version, String url, String digest, long size) {
        UpdateRules.validate(tag, version, url, digest, size);
    }

    private static void invalidVersionComparison(String first, String second) {
        try {
            UpdateRules.compareVersions(first, second);
            throw new AssertionError("invalid version accepted: " + first + ", " + second);
        } catch (IllegalArgumentException expected) {}
    }

    private static void validRedirect(String url) {
        UpdateRules.validateDownloadRedirect(url);
    }

    private static void invalidRedirect(String url) {
        try {
            UpdateRules.validateDownloadRedirect(url);
            throw new AssertionError("invalid redirect accepted: " + url);
        } catch (IllegalArgumentException expected) {}
    }

    public static void main(String[] args) {
        require(UpdateRules.compareVersions("1.2.0", "1.1.9") > 0);
        require(UpdateRules.compareVersions("2.0.0", "1.99.99") > 0);
        require(UpdateRules.compareVersions("1.2.3", "1.2.3") == 0);
        require(UpdateRules.compareVersions("1.2.2", "1.2.3") < 0);
        require(UpdateRules.compareVersions("999999999999999999999.0.0", "999999999999999999998.999.999") > 0);
        invalidVersionComparison("invalid", "1.2.3");
        invalidVersionComparison("v1.2.3", "1.2.3");
        invalidVersionComparison("1.02.3", "1.2.3");
        invalidVersionComparison(null, "1.2.3");
        valid("v1.2.3", "1.2.3", URL, HASH, 1);
        valid("v1.2.3", "1.2.3", URL, HASH, UpdateRules.MAX_SIZE);
        invalid("v1.2.3", "1.2.4", URL, HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL.replace("github.com", "github.com.attacker.test"), HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL.replace("Aigooz", "someone"), HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL.replace("pp-api-mobile/releases", "pp-api-mobile-updates/releases"), HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL.replace("v1.2.3/", "v1.2.4/"), HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL + "?download=1", HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL, "", 1024);
        invalid("v1.2.3", "1.2.3", URL, HASH, 0);
        invalid("v1.2.3", "1.2.3", URL, HASH, UpdateRules.MAX_SIZE + 1);
        invalid("v1.2.3-beta", "1.2.3-beta", URL, HASH, 1024);
        invalid("1.2.3", "1.2.3", URL.replace("v1.2.3/", "1.2.3/"), HASH, 1024);
        invalid("v1.2", "1.2", URL.replace("v1.2.3/", "v1.2/"), HASH, 1024);
        invalid("v1.02.3", "1.02.3", URL.replace("v1.2.3/", "v1.02.3/"), HASH, 1024);
        invalid("v1.2.3+build", "1.2.3+build", URL.replace("v1.2.3/", "v1.2.3+build/"), HASH, 1024);
        invalid("v1.2.3.4", "1.2.3.4", URL.replace("v1.2.3/", "v1.2.3.4/"), HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL.replace("https://", "http://"), HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL + "#fragment", HASH, 1024);
        invalid("v1.2.3", "1.2.3", URL, HASH.replace("sha256:", "sha257:"), 1024);
        invalid("v1.2.3", "1.2.3", URL, HASH.substring(0, HASH.length() - 1), 1024);
        invalid("v1.2.3", "1.2.3", URL, HASH + "0", 1024);
        invalid("v1.2.3", "1.2.3", URL, HASH, -1);
        validRedirect("https://github.com/Aigooz/pp-api-mobile/releases/download/v1.2.3/Pp-API-android.apk");
        validRedirect("https://release-assets.githubusercontent.com/github-production-release-asset/asset-id?token=abc");
        validRedirect("https://objects.githubusercontent.com/asset");
        invalidRedirect("http://release-assets.githubusercontent.com/asset");
        invalidRedirect("https://example.com/asset");
        invalidRedirect("https://github.com.attacker.test/asset");
        invalidRedirect("https://github.com:444/asset");
        invalidRedirect("https://user@github.com/asset");
        invalidRedirect("https://github.com/asset#fragment");
        invalidRedirect("https://objects.githubusercontent.com/asset#fragment");
        System.out.println("Update rules: version ordering and release validation passed");
    }
}
