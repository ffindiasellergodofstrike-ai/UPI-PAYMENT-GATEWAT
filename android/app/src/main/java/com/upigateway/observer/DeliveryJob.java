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

import org.json.JSONObject;

import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.Future;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

import javax.net.ssl.HttpsURLConnection;

public class DeliveryJob extends JobService {
    private static final int JOB_ID = 24058;
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private Future<?> work;
    private JobParameters active;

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
            for (Map.Entry<String, ?> item : queue.getAll().entrySet()) {
                if (Thread.currentThread().isInterrupted()) return;
                try {
                    String original = (String) item.getValue();
                    JSONObject event = new JSONObject(original);
                    if (event.getLong("postedAt") >= System.currentTimeMillis() - 86_400_000L && !send(original)) {
                        retry = true;
                        continue;
                    }
                    queue.edit().remove(item.getKey()).apply();
                } catch (Exception error) {
                    retry = true;
                }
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

    @Override public void onDestroy() {
        executor.shutdownNow();
        super.onDestroy();
    }

    private boolean send(String original) throws Exception {
        SharedPreferences config = ObserverStorage.config(this);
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
            return status >= 200 && status < 300;
        } finally {
            conn.disconnect();
        }
    }
}
