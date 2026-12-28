package app.shadow.mobile;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

@CapacitorPlugin(name = "ShadowDownload")
public class ShadowDownloadPlugin extends Plugin {
    private static final int MAX_BYTES = 192 * 1024;
    private static final long IDLE_MS = 5 * 60_000L;

    // One writer, confined to Capacitor's serial plugin thread (including picker results).
    private boolean picking;
    private Intent picker;
    private FileInputStream staged;
    private String id;
    private Uri target;
    private OutputStream output;
    private Handler timer;
    private final Runnable idle = this::discard;

    private ContentResolver resolver() {
        return getContext().getContentResolver();
    }

    @PluginMethod
    public void begin(PluginCall call) {
        if (picking || id != null) {
            call.reject("Another download is in progress");
            return;
        }
        String name = call.getString("name", "").trim();
        String mime = call.getString("mime");
        if (call.getData().length() != 2 || mime == null || name.isEmpty()
            || name.equals(".") || name.equals("..") || name.getBytes(StandardCharsets.UTF_8).length > 240
            || !name.matches("[^\\p{Cntrl}\\\\/:*?\"<>|]+")) {
            call.reject("Invalid download name");
            return;
        }
        if (mime.length() > 255 || !mime.matches("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+")) {
            mime = "application/octet-stream";
        }
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                // CREATE_DOCUMENT allocates a new name on collisions, unlike OPEN_DOCUMENT.
                picker = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE).setType(mime).putExtra(Intent.EXTRA_TITLE, name);
                // Keep the WebView foregrounded until fetch is complete. Unlink the private
                // file immediately: the open descriptors retain its data until close or process death.
                File temp = File.createTempFile("download-", ".tmp", getContext().getCacheDir());
                try {
                    output = new FileOutputStream(temp);
                    staged = new FileInputStream(temp);
                } finally {
                    if (!temp.delete()) throw new IOException("Cannot unlink download cache");
                }
                started(call);
                return;
            }
            // Insert only; MediaStore resolves collisions and expires abandoned pending rows
            // even if the process dies before handleOnDestroy runs.
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            open(resolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values));
            started(call);
        } catch (Exception e) {
            picking = false;
            fail(call, "Cannot create download");
        }
    }

    @ActivityCallback
    private void documentCreated(PluginCall call, ActivityResult result) {
        execute(() -> {
            if (!picking) return;
            picking = false;
            Intent data = result.getData();
            Uri uri = data == null ? null : data.getData();
            if (result.getResultCode() != Activity.RESULT_OK || call == null || staged == null) {
                if (result.getResultCode() == Activity.RESULT_OK && uri != null
                    && ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) target = uri;
                boolean removed = discard();
                if (call != null) {
                    if (removed) call.reject("Save cancelled", "CANCELLED");
                    else call.reject("Cannot remove incomplete download");
                }
                return;
            }
            try {
                open(uri);
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = staged.read(buffer)) != -1) output.write(buffer, 0, count);
                output.close();
                staged.close();
                clear();
                call.resolve();
            } catch (Exception e) {
                fail(call, "Cannot save selected document");
            }
        });
    }

    private void open(Uri uri) throws IOException {
        if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) throw new IOException();
        target = uri;
        output = resolver().openOutputStream(uri, "w");
        if (output == null) throw new IOException();
    }

    private void started(PluginCall call) {
        id = UUID.randomUUID().toString();
        timer = new Handler(Looper.myLooper());
        timer.postDelayed(idle, IDLE_MS);
        JSObject result = new JSObject();
        result.put("id", id);
        call.resolve(result);
    }

    private boolean active(PluginCall call) {
        if (!picking && id != null && id.equals(call.getString("id"))) return true;
        call.reject("Unknown or expired download");
        return false;
    }

    @PluginMethod
    public void append(PluginCall call) {
        if (!active(call)) return;
        String data = call.getString("data");
        if (call.getData().length() != 2 || data == null || data.isEmpty() || data.length() > MAX_BYTES / 3 * 4) {
            fail(call, "Invalid download chunk size");
            return;
        }
        try {
            byte[] bytes = Base64.decode(data, Base64.NO_WRAP);
            // Android's decoder silently skips non-alphabet characters.
            if (!Base64.encodeToString(bytes, Base64.NO_WRAP).equals(data)) {
                fail(call, "Invalid base64 download chunk");
                return;
            }
            output.write(bytes);
            timer.removeCallbacks(idle);
            timer.postDelayed(idle, IDLE_MS);
            call.resolve();
        } catch (Exception e) {
            fail(call, "Cannot write download chunk");
        }
    }

    @PluginMethod
    public void finish(PluginCall call) {
        if (!active(call)) return;
        try {
            output.close();
            output = null;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                timer.removeCallbacks(idle);
                picking = true;
                startActivityForResult(call, picker, "documentCreated");
                return;
            } else {
                ContentValues ready = new ContentValues();
                ready.put(MediaStore.MediaColumns.IS_PENDING, 0);
                if (resolver().update(target, ready, null, null) != 1) throw new IOException();
            }
            clear();
            call.resolve();
        } catch (Exception e) {
            picking = false;
            fail(call, "Cannot finalize download");
        }
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        if (id != null && id.equals(call.getString("id")) && !discard()) {
            call.reject("Cannot remove incomplete download");
            return;
        }
        call.resolve();
    }

    private void clear() {
        if (timer != null) timer.removeCallbacks(idle);
        timer = null;
        id = null;
        staged = null;
        picker = null;
        output = null;
        target = null;
    }

    private void fail(PluginCall call, String message) {
        call.reject(discard() ? message : message + "; cannot remove incomplete download");
    }

    private boolean discard() {
        try {
            if (staged != null) staged.close();
        } catch (IOException ignored) {
            // The staging file has already been unlinked.
        }
        try {
            if (output != null) output.close();
        } catch (Exception ignored) {
            // Still attempt deletion after a failed close (e.g. disk full).
        }
        if (target == null) {
            clear();
            return true;
        }
        boolean removed;
        try {
            removed = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                ? resolver().delete(target, null, null) == 1
                : DocumentsContract.deleteDocument(resolver(), target);
        } catch (Exception e) {
            removed = false;
        } finally {
            clear();
        }
        if (!removed) Log.w("ShadowDownload", "Cannot remove incomplete download");
        return removed;
    }

    @Override
    protected void handleOnDestroy() {
        execute(this::discard);
    }
}
