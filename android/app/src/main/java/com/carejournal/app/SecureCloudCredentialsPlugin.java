package com.carejournal.app;

import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

@CapacitorPlugin(name = "SecureCloudCredentials")
public final class SecureCloudCredentialsPlugin extends Plugin {
    private static final String KEY_ALIAS = "CareJournal.CloudSync.Credentials.v1";
    private static final String PREFERENCES = "carejournal-secure-cloud";
    private static final int GCM_TAG_BITS = 128;

    @PluginMethod
    public void get(PluginCall call) {
        try {
            SharedPreferences preferences = getContext().getSharedPreferences(PREFERENCES, 0);
            String encodedIv = preferences.getString("iv", null);
            String encodedCiphertext = preferences.getString("ciphertext", null);
            JSObject result = new JSObject();
            if (encodedIv == null || encodedCiphertext == null) {
                result.put("value", (String) null);
                call.resolve(result);
                return;
            }
            byte[] iv = Base64.decode(encodedIv, Base64.NO_WRAP);
            byte[] ciphertext = Base64.decode(encodedCiphertext, Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, loadKey(), new GCMParameterSpec(GCM_TAG_BITS, iv));
            result.put("value", new String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8));
            call.resolve(result);
            Arrays.fill(ciphertext, (byte) 0);
        } catch (Exception error) {
            call.reject("无法安全读取云同步凭据；请重新保存服务器配置", error);
        }
    }

    @PluginMethod
    public void set(PluginCall call) {
        String value = call.getString("value");
        if (value == null || value.isEmpty()) {
            call.reject("云同步凭据不能为空");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, loadKey());
            byte[] ciphertext = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            SharedPreferences preferences = getContext().getSharedPreferences(PREFERENCES, 0);
            boolean saved = preferences.edit()
                .putString("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .putString("ciphertext", Base64.encodeToString(ciphertext, Base64.NO_WRAP))
                .commit();
            Arrays.fill(ciphertext, (byte) 0);
            if (!saved) throw new IllegalStateException("无法写入安全存储");
            call.resolve();
        } catch (Exception error) {
            call.reject("无法安全保存云同步凭据", error);
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        try {
            boolean removed = getContext().getSharedPreferences(PREFERENCES, 0)
                .edit()
                .clear()
                .commit();
            if (!removed) throw new IllegalStateException("无法清除安全存储");
            call.resolve();
        } catch (Exception error) {
            call.reject("无法清除云同步凭据", error);
        }
    }

    private SecretKey loadKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (keyStore.containsAlias(KEY_ALIAS)) {
            return (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build());
        return generator.generateKey();
    }
}
