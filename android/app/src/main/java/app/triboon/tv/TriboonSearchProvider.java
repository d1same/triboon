package app.triboon.tv;

import android.app.SearchManager;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.provider.BaseColumns;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Lightweight read-only Android TV Global Search provider.
 * Queries the token-free local TvHomeSync cache (0ms, zero network/auth overhead)
 * and always includes a fallback row that opens full Triboon search for any query.
 */
public final class TriboonSearchProvider extends ContentProvider {
    private static final String[] COLUMNS = new String[]{
            BaseColumns._ID,
            SearchManager.SUGGEST_COLUMN_TEXT_1,
            SearchManager.SUGGEST_COLUMN_TEXT_2,
            SearchManager.SUGGEST_COLUMN_RESULT_CARD_IMAGE,
            SearchManager.SUGGEST_COLUMN_INTENT_DATA
    };

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        MatrixCursor cursor = new MatrixCursor(COLUMNS);
        String rawQuery = "";
        if (selectionArgs != null && selectionArgs.length > 0 && selectionArgs[0] != null) {
            rawQuery = selectionArgs[0].trim();
        } else if (uri != null) {
            String last = uri.getLastPathSegment();
            if (last != null && !SearchManager.SUGGEST_URI_PATH_QUERY.equals(last)) {
                rawQuery = last.trim();
            }
        }
        if (rawQuery.length() > 120) rawQuery = rawQuery.substring(0, 120);
        if (rawQuery.isEmpty() || getContext() == null) return cursor;

        String qLow = rawQuery.toLowerCase(Locale.US);
        int id = 1;
        Set<String> seen = new HashSet<>();
        JSONObject cache = TvHomeSync.readCache(getContext());
        if (cache != null) {
            id = appendMatches(cursor, cache.optJSONArray("watchNext"), qLow, seen, id, "play");
            id = appendMatches(cursor, cache.optJSONArray("recommendations"), qLow, seen, id, "open");
        }
        cursor.addRow(new Object[]{
                id,
                "Search \"" + rawQuery + "\" on Triboon",
                "Movies, TV Shows & Live TV",
                null,
                "triboon://search?q=" + Uri.encode(rawQuery)
        });
        return cursor;
    }

    private static int appendMatches(MatrixCursor cursor, JSONArray arr, String qLow,
                                     Set<String> seen, int nextId, String action) {
        if (arr == null) return nextId;
        int n = Math.min(arr.length(), 15);
        for (int i = 0; i < n && seen.size() < 8; i++) {
            JSONObject it = arr.optJSONObject(i);
            if (it == null) continue;
            String key = it.optString("key", "").trim();
            String title = it.optString("title", "").trim();
            if (key.isEmpty() || title.isEmpty() || seen.contains(key)) continue;
            if (!title.toLowerCase(Locale.US).contains(qLow)) continue;
            seen.add(key);
            String bg = it.optString("backdrop", "");
            if (!bg.startsWith("https://image.tmdb.org/")) bg = null;
            cursor.addRow(new Object[]{
                    nextId++,
                    title,
                    it.optString("subtitle", "Triboon"),
                    bg,
                    "triboon://" + action + "?key=" + Uri.encode(key)
            });
        }
        return nextId;
    }

    @Override public String getType(Uri uri) { return SearchManager.SUGGEST_MIME_TYPE; }
    @Override public Uri insert(Uri uri, ContentValues values) { return null; }
    @Override public int delete(Uri uri, String selection, String[] selectionArgs) { return 0; }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) { return 0; }
}
