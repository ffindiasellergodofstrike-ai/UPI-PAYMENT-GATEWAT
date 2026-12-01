package com.upigateway.observer;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyProperties;
import android.security.keystore.KeyProtection;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

final class ObserverStorage {
    private static final String ALIAS = "gateway-observer-hmac";

    static SharedPreferences config(Context ctx) {
        return ctx.getSharedPreferences("observer", Context.MODE_PRIVATE);
    }

    static SharedPreferences queue(Context ctx) {
        return ctx.getSharedPreferences("pending-events", Context.MODE_PRIVATE);
    }

    private static KeyStore keyStore() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    static void setKey(String secret) throws Exception {
        SecretKeySpec key = new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256");
        KeyProtection protection = new KeyProtection.Builder(KeyProperties.PURPOSE_SIGN)
            .setDigests(KeyProperties.DIGEST_SHA256).build();
        keyStore().setEntry(ALIAS, new KeyStore.SecretKeyEntry(key), protection);
    }

    static String signature(String value) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(keyStore().getKey(ALIAS, null));
        return hex(mac.doFinal(value.getBytes(StandardCharsets.UTF_8)));
    }

    static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            int unsigned = value & 255;
            out.append(Character.forDigit(unsigned >>> 4, 16));
            out.append(Character.forDigit(unsigned & 15, 16));
        }
        return out.toString();
    }
}
