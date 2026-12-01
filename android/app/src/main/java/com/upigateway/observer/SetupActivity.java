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

import java.net.URI;

public class SetupActivity extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setPadding(32, 48, 32, 32);
        setContentView(panel);
        TextView title = new TextView(this);
        title.setText("Paytm Business observer");
        title.setTextSize(24);
        panel.addView(title);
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
                ObserverStorage.setKey(key);
                ObserverStorage.queue(this).edit().clear().commit();
                ObserverStorage.config(this).edit().putString("origin", "https://" + origin.getRawAuthority())
                    .putString("device", id).commit();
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
    }

    private EditText field(LinearLayout panel, String hint) {
        EditText field = new EditText(this);
        field.setSingleLine();
        field.setHint(hint);
        panel.addView(field);
        return field;
    }
}
