package com.upigateway.observer;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.provider.Settings;
import android.text.InputType;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.ScrollView;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.SharedPreferences;
import android.net.Uri;
import java.util.Date;

import java.net.URI;

public class SetupActivity extends Activity {
    private TextView delivery;
    private final SharedPreferences.OnSharedPreferenceChangeListener changes =
        (preferences, name) -> refreshStatus();

    @Override public void onResume() {
        super.onResume();
        ObserverStorage.config(this).registerOnSharedPreferenceChangeListener(changes);
        ObserverStorage.queue(this).registerOnSharedPreferenceChangeListener(changes);
        refreshStatus();
        if (!ObserverStorage.queue(this).getAll().isEmpty()) DeliveryJob.schedule(this);
    }

    @Override public void onPause() {
        ObserverStorage.config(this).unregisterOnSharedPreferenceChangeListener(changes);
        ObserverStorage.queue(this).unregisterOnSharedPreferenceChangeListener(changes);
        super.onPause();
    }

    private void refreshStatus() {
        SharedPreferences config = ObserverStorage.config(this);
        boolean enabled = getSystemService(NotificationManager.class)
            .isNotificationListenerAccessGranted(new ComponentName(this, PaytmListener.class));
        long at = config.getLong("lastAt", 0);
        delivery.setText("Notification access: " + (enabled ? "On" : "Off") +
            "\nQueued: " + ObserverStorage.queue(this).getAll().size() +
            "\nLast response: " + config.getString("lastResult", "None") +
            (at == 0 ? "" : "\n" + java.text.DateFormat.getDateTimeInstance().format(new Date(at))));
    }

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(32, 48, 32, 32);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(panel);
        setContentView(scroll);
        TextView title = new TextView(this);
        title.setText("UPI Gateway Observer 1.1");
        title.setTextSize(24);
        panel.addView(title);
        delivery = new TextView(this);
        delivery.setPadding(0, 24, 0, 24);
        panel.addView(delivery);
        EditText url = field(panel, "Gateway origin (https://…)");
        EditText device = field(panel, "Observer device ID");
        EditText secret = field(panel, "Observer signing secret");
        secret.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        url.setText(ObserverStorage.config(this).getString("origin", ""));
        device.setText(ObserverStorage.config(this).getString("device", ""));
        TextView status = new TextView(this);
        Button save = new Button(this);
        save.setText("Save observer configuration");
        panel.addView(save);
        panel.addView(status);
        save.setOnClickListener(view -> {
            try {
                URI origin = URI.create(url.getText().toString().trim());
                String id = device.getText().toString().trim();
                String key = secret.getText().toString().trim();
                if (!"https".equals(origin.getScheme()) || origin.getHost() == null ||
                    origin.getUserInfo() != null || origin.getQuery() != null || origin.getFragment() != null ||
                    !(origin.getPath().isEmpty() || "/".equals(origin.getPath())) ||
                    !id.matches("[A-Za-z0-9_-]{1,64}") || key.length() < 32) {
                    throw new IllegalArgumentException();
                }
                SharedPreferences config = ObserverStorage.config(this);
                if (!ObserverStorage.queue(this).getAll().isEmpty() &&
                    (!("https://" + origin.getRawAuthority()).equals(config.getString("origin", "")) ||
                     !id.equals(config.getString("device", "")))) {
                    status.setText("Wait for pending deliveries before changing gateway or device.");
                    return;
                }
                ObserverStorage.setKey(key);
                ObserverStorage.config(this).edit().putString("origin", "https://" + origin.getRawAuthority())
                    .putString("device", id).commit();
                if (!ObserverStorage.queue(this).getAll().isEmpty()) DeliveryJob.schedule(this);
                secret.setText("");
                status.setText("Configuration saved. Enable notification access below.");
            } catch (Exception error) {
                status.setText("Enter an HTTPS origin, device ID and a signing secret of at least 32 characters.");
            }
        });
        Button permission = new Button(this);
        permission.setText("Open notification access settings");
        panel.addView(permission);
        permission.setOnClickListener(view -> startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)));
        TextView help = new TextView(this);
        help.setText("For locked-screen delivery, allow background data, unrestricted battery and auto-start for this app and Paytm for Business. Unlock once after reboot.");
        panel.addView(help);
        Button settings = new Button(this);
        settings.setText("Open app settings");
        settings.setOnClickListener(view -> startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.parse("package:" + getPackageName()))));
        panel.addView(settings);
    }

    private EditText field(LinearLayout panel, String hint) {
        EditText field = new EditText(this);
        field.setSingleLine();
        field.setHint(hint);
        panel.addView(field);
        return field;
    }
}
