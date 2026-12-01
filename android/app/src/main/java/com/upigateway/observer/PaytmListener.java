package com.upigateway.observer;

import android.app.Notification;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

public class PaytmListener extends NotificationListenerService {
    private static final String PAYTM_PACKAGE = "com.paytm.business";

    @Override public void onListenerConnected() {
        StatusBarNotification[] notifications = getActiveNotifications();
        if (notifications != null) {
            for (StatusBarNotification notification : notifications) onNotificationPosted(notification);
        }
        if (!ObserverStorage.queue(this).getAll().isEmpty()) DeliveryJob.schedule(this);
    }

    @Override public void onNotificationPosted(StatusBarNotification notification) {
        if (!PAYTM_PACKAGE.equals(notification.getPackageName()) ||
            !ObserverStorage.config(this).contains("origin") ||
            notification.getPostTime() < System.currentTimeMillis() - 86_400_000L ||
            (notification.getNotification().flags & Notification.FLAG_GROUP_SUMMARY) != 0) return;
        Bundle extras = notification.getNotification().extras;
        String title = text(extras.getCharSequence(Notification.EXTRA_TITLE), 256);
        CharSequence content = extras.getCharSequence(Notification.EXTRA_BIG_TEXT);
        if (content == null) content = extras.getCharSequence(Notification.EXTRA_TEXT);
        String text = text(content, 3000);
        if (!(title + " " + text).toLowerCase(java.util.Locale.ROOT).contains("received")) return;
        try {
            String identity = notification.getKey() + "\n" + notification.getPostTime() + "\n" + title + "\n" + text;
            String id = ObserverStorage.hex(MessageDigest.getInstance("SHA-256")
                .digest(identity.getBytes(StandardCharsets.UTF_8)));
            JSONObject data = new JSONObject().put("packageName", PAYTM_PACKAGE).put("id", id)
                .put("postedAt", notification.getPostTime()).put("title", title).put("text", text);
            ObserverStorage.queue(this).edit().putString(id, data.toString()).apply();
            DeliveryJob.schedule(this);
        } catch (Exception error) {
            android.util.Log.w("GatewayObserver", "Unable to queue Paytm notification");
        }
    }

    private String text(CharSequence value, int limit) {
        return value == null ? "" : value.subSequence(0, Math.min(value.length(), limit)).toString();
    }
}
