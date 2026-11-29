package com.ppapi.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;

/**
 * Exposes the update APK and generated-image share cache through small,
 * deliberately constrained content URIs.
 */
public final class UpdateFileProvider extends ContentProvider {
    static final String AUTHORITY_SUFFIX = ".updates";

    static Uri uriFor(Context context) {
        return new Uri.Builder().scheme("content")
                .authority(context.getPackageName() + AUTHORITY_SUFFIX)
                .appendPath(UpdateClient.ASSET_NAME).build();
    }

    static Uri uriForImage(Context context, File file) {
        ProviderInfo info = context.getPackageManager().resolveContentProvider(
                context.getPackageName() + AUTHORITY_SUFFIX, 0);
        if (info == null) throw new IllegalStateException("图片分享服务未配置");
        return new Uri.Builder().scheme("content")
                .authority(context.getPackageName() + AUTHORITY_SUFFIX)
                .appendPath("images")
                .appendPath(file.getName()).build();
    }

    @Override public boolean onCreate() { return true; }

    private File target() { return MainActivity.updateFile(getContext()); }

    private File sharedImage(Uri uri) {
        java.util.List<String> segments = uri.getPathSegments();
        if (segments.size() != 2 || !"images".equals(segments.get(0))) return null;
        String name = segments.get(1);
        if (name == null || name.isEmpty() || !name.matches("[A-Za-z0-9._-]+")) return null;
        File dir = new File(getContext().getCacheDir(), "shared-images");
        File file = new File(dir, name);
        try {
            if (!file.getCanonicalPath().startsWith(dir.getCanonicalPath() + File.separator)) return null;
        } catch (java.io.IOException e) { return null; }
        return file;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws java.io.FileNotFoundException {
        File shared = sharedImage(uri);
        if (shared != null) {
            if (!shared.isFile()) throw new java.io.FileNotFoundException("分享图片不存在");
            return ParcelFileDescriptor.open(shared, ParcelFileDescriptor.MODE_READ_ONLY);
        }
        File file = target();
        if (file == null || !file.isFile()) throw new java.io.FileNotFoundException("安装包不存在");
        if (!UpdateClient.ASSET_NAME.equals(uri.getLastPathSegment())) throw new java.io.FileNotFoundException("未知文件");
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file = sharedImage(uri);
        if (file == null) file = target();
        if (file == null || !file.isFile()) return null;
        String[] columns = projection != null ? projection
                : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(columns, 1);
        Object[] row = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            if (OpenableColumns.SIZE.equals(columns[i])) row[i] = file.length();
            else row[i] = file.getName();
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override public String getType(Uri uri) {
        return sharedImage(uri) != null ? "image/png" : "application/vnd.android.package-archive";
    }

    @Override public Uri insert(Uri uri, ContentValues values) { return null; }

    @Override public int delete(Uri uri, String selection, String[] selectionArgs) { return 0; }

    @Override public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) { return 0; }
}
