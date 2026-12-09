package com.veloxai.app;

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

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Local vault bridge backed by AndroidKeyStore.
 *
 * The AES-256-GCM key is generated inside the hardware-backed AndroidKeyStore and never
 * leaves it: encrypt() and decrypt() run entirely in native code and only ciphertext /
 * plaintext cross the bridge. The key is non-exportable by construction.
 */
@CapacitorPlugin(name = "VeloxKeystore")
public class VeloxKeystorePlugin extends Plugin {

    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "velox_local_vault_v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int GCM_TAG_BITS = 128;
    private static final int MIN_IV_BYTES = 12;
    private static final int MAX_IV_BYTES = 16;

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE_PROVIDER);
        keyStore.load(null);
        if (keyStore.containsAlias(KEY_ALIAS)) {
            KeyStore.Entry entry = keyStore.getEntry(KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
        generator.init(new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build());
        return generator.generateKey();
    }

    @PluginMethod
    public void encrypt(PluginCall call) {
        String plaintext = call.getString("plaintext");
        if (plaintext == null) {
            call.reject("plaintext is required");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            byte[] iv = cipher.getIV();
            byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            // Packed layout: [iv length (1 byte)][iv][ciphertext+tag]
            byte[] packed = new byte[1 + iv.length + ciphertext.length];
            packed[0] = (byte) iv.length;
            System.arraycopy(iv, 0, packed, 1, iv.length);
            System.arraycopy(ciphertext, 0, packed, 1 + iv.length, ciphertext.length);
            JSObject result = new JSObject();
            result.put("ciphertext", Base64.encodeToString(packed, Base64.NO_WRAP));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("keystore encrypt failed", error);
        }
    }

    @PluginMethod
    public void decrypt(PluginCall call) {
        String payload = call.getString("ciphertext");
        if (payload == null) {
            call.reject("ciphertext is required");
            return;
        }
        try {
            byte[] packed = Base64.decode(payload, Base64.NO_WRAP);
            int ivLength = packed.length > 0 ? (packed[0] & 0xff) : 0;
            if (ivLength < MIN_IV_BYTES || ivLength > MAX_IV_BYTES || packed.length <= 1 + ivLength) {
                call.reject("malformed ciphertext");
                return;
            }
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(
                    Cipher.DECRYPT_MODE,
                    getOrCreateKey(),
                    new GCMParameterSpec(GCM_TAG_BITS, packed, 1, ivLength));
            byte[] plaintext = cipher.doFinal(packed, 1 + ivLength, packed.length - 1 - ivLength);
            JSObject result = new JSObject();
            result.put("plaintext", new String(plaintext, StandardCharsets.UTF_8));
            call.resolve(result);
        } catch (Exception error) {
            call.reject("keystore decrypt failed", error);
        }
    }
}
