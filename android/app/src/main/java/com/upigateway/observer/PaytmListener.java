package com.upigateway.observer;

import android.app.Notification;
import android.content.ComponentName;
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

    @Override public void onListenerDisconnected() {
        requestRebind(new ComponentName(this, PaytmListener.class));
    }

    @Override public void onNotificationPosted(StatusBarNotification notification) {
        if (!PAYTM_PACKAGE.equals(notification.getPackageName()) ||
            !ObserverStorage.config(this).contains("origin") ||
            notification.getPostTime() < System.currentTimeMillis() - 86_400_000L ||
            (notification.getNotification().flags & Notification.FLAG_GROUP_SUMMARY) != 0) return;
        Bundle extras = notification.getNotification().extras;
        String title = text(extras.getCharSequence(Notification.EXTRA_TITLE), 256);
        CharSequence content = extras.getCharSequence(Notification.EXTRA_BIG_TEXT);
        CharSequence shortText = extras.getCharSequence(Notification.EXTRA_TEXT);
        if (content == null || content.length() == 0) content = shortText;
        // Some devices put the timestamp only in the collapsed notification.
        else if (shortText != null && !content.toString().contains(shortText)) {
            content = text(shortText, 1000) + "\n" + content;
        }
        String text = text(content, 3000);
        if (!isCredit(title, text)) return;
        try {
            String identity = notification.getKey() + "\n" + notification.getPostTime() + "\n" + title + "\n" + text;
            String id = ObserverStorage.hex(MessageDigest.getInstance("SHA-256")
                .digest(identity.getBytes(StandardCharsets.UTF_8)));
            JSONObject data = new JSONObject().put("packageName", PAYTM_PACKAGE).put("id", id)
                .put("postedAt", notification.getPostTime()).put("title", title).put("text", text);
            if (!ObserverStorage.queue(this).contains(id)) {
                ObserverStorage.queue(this).edit().putString(id, data.toString()).apply();
                DeliveryJob.deliverNow(this, id);
            }
        } catch (Exception error) {
            android.util.Log.w("GatewayObserver", "Unable to queue Paytm notification");
        }
    }

    static boolean isCredit(String title, String text) {
        String line = (title + " " + text).toLowerCase(java.util.Locale.ROOT);
        return line.contains("received") || line.contains("credited") || line.contains("प्राप्त हुआ");
    }

    private String text(CharSequence value, int limit) {
        return value == null ? "" : value.subSequence(0, Math.min(value.length(), limit)).toString();
    }
}
