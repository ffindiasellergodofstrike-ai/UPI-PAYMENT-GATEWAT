package com.upigateway.observer;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;

import org.json.JSONObject;

import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Future;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

import javax.net.ssl.HttpsURLConnection;

public class DeliveryJob extends JobService {
    private static final int JOB_ID = 24058;
    // Serialize foreground attempts and persisted retries so both can safely
    // drain the same queue. A stopped JobService must not cancel new alerts.
    private static final ExecutorService executor = Executors.newSingleThreadExecutor();
    private Future<?> work;
    private JobParameters active;

    static void deliverNow(Context context, String id) {
        Context app = context.getApplicationContext();
        schedule(app);
        // A notification callback may be the only time the CPU is awake.
        // Never wake the screen or wait for the network on the listener thread.
        PowerManager.WakeLock lock = app.getSystemService(PowerManager.class)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "UPIObserver:delivery");
        lock.setReferenceCounted(false);
        lock.acquire(25_000);
        executor.execute(() -> {
            try {
                deliverOne(app, id);
            } finally {
                lock.release();
            }
        });
    }

    static void schedule(Context context) {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler.getPendingJob(JOB_ID) != null) return;
        scheduler.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(context, DeliveryJob.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true)
            .setBackoffCriteria(10_000, JobInfo.BACKOFF_POLICY_EXPONENTIAL).build());
    }

    @Override public boolean onStartJob(JobParameters params) {
        active = params;
        work = executor.submit(() -> {
            boolean retry = false;
            SharedPreferences queue = ObserverStorage.queue(this);
            for (String id : queue.getAll().keySet()) {
                if (Thread.currentThread().isInterrupted()) return;
                if (!deliverOne(this, id)) retry = true;
            }
            final boolean deliveryFailed = retry;
            new Handler(Looper.getMainLooper()).post(() -> {
                if (active != params) return;
                active = null;
                jobFinished(params, deliveryFailed || !queue.getAll().isEmpty());
            });
        });
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        active = null;
        if (work != null) work.cancel(true);
        return true;
    }

    private static boolean deliverOne(Context context, String id) {
        SharedPreferences queue = ObserverStorage.queue(context);
        String original = queue.getString(id, null);
        if (original == null) return true;
        SharedPreferences config = ObserverStorage.config(context);
        try {
            long posted = new JSONObject(original).getLong("postedAt");
            String result = posted < System.currentTimeMillis() - 86_400_000L
                ? "expired locally" : send(config, original);
            config.edit().putString("lastResult", result).putLong("lastAt", System.currentTimeMillis()).apply();
            queue.edit().remove(id).apply();
            return true;
        } catch (Exception error) {
            config.edit().putString("lastResult", "Delivery pending · check network and configuration")
                .putLong("lastAt", System.currentTimeMillis()).apply();
            return false;
        }
    }

    private static String send(SharedPreferences config, String original) throws Exception {
        String origin = config.getString("origin", "");
        String device = config.getString("device", "");
        String timestamp = Long.toString(System.currentTimeMillis() / 1000);
        String signature = ObserverStorage.signature(device + "." + timestamp + "." + original);
        byte[] bytes = new JSONObject().put("deviceId", device).put("payload", original)
            .toString().getBytes(StandardCharsets.UTF_8);
        HttpsURLConnection conn = (HttpsURLConnection) new URL(origin + "/api/gateway?action=android").openConnection();
        try {
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(12000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setFixedLengthStreamingMode(bytes.length);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("X-Observer-Timestamp", timestamp);
            conn.setRequestProperty("X-Observer-Signature", signature);
            try (java.io.OutputStream stream = conn.getOutputStream()) { stream.write(bytes); }
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) throw new java.io.IOException("Delivery failed");
            try (InputStream stream = conn.getInputStream()) {
                ByteArrayOutputStream response = new ByteArrayOutputStream();
                byte[] buffer = new byte[1024];
                int count;
                while ((count = stream.read(buffer)) != -1) {
                    if (response.size() + count > 8192) throw new java.io.IOException("Oversize response");
                    response.write(buffer, 0, count);
                }
                JSONObject ack = new JSONObject(response.toString("UTF-8"));
                String result = ack.getString("result");
                // The server deduplicates terminal outcomes by notification ID.
                // Replaying an unmatched receipt cannot change its decision.
                switch (result) {
                    case "succeeded": case "already_succeeded": case "detected":
                    case "conflict": case "unmatched": case "ambiguous": case "ignored":
                        return result + (ack.has("reason") ? " · " + ack.optString("reason") : "");
                    default: throw new java.io.IOException("Missing gateway acknowledgement");
                }
            }
        } finally {
            conn.disconnect();
        }
    }
}
