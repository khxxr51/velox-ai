package com.veloxai.app;

import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyInfo;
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
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Local vault bridge backed by AndroidKeyStore.
 *
 * The AES-256-GCM key is generated inside the hardware-backed AndroidKeyStore and never
 * leaves it: encrypt() and decrypt() run entirely in native code and only ciphertext /
 * plaintext cross the bridge. The key is non-exportable by construction.
 *
 * When the user has configured a PIN, the bridge carries an opaque string that is already a
 * PBKDF2-SHA512(PIN) encrypted envelope (see src/lib/cryptoStorage.ts). The keystore wraps it
 * with a second layer keyed to the hardware, so reading the vault requires both the unlocked
 * keystore AND the correct PIN. This plugin never sees the PIN and never exports a key.
 *
 * Every encrypt/decrypt response also reports what AndroidKeyStore itself verified about the
 * key: hardwareBacked (boolean), securityLevel ("STRONGBOX" | "TRUSTED_ENVIRONMENT" |
 * "SOFTWARE" | "UNKNOWN") and hardwareBackedKnown (boolean). A failed verification is never
 * reported as hardware-backed — it is reported as UNKNOWN with hardwareBackedKnown=false.
 */
@CapacitorPlugin(name = "VeloxKeystore")
public class VeloxKeystorePlugin extends Plugin {

    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "velox_local_vault_v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int GCM_TAG_BITS = 128;
    private static final int MIN_IV_BYTES = 12;
    private static final int MAX_IV_BYTES = 16;

    private static final String LEVEL_STRONGBOX = "STRONGBOX";
    private static final String LEVEL_TRUSTED_ENVIRONMENT = "TRUSTED_ENVIRONMENT";
    private static final String LEVEL_SOFTWARE = "SOFTWARE";
    private static final String LEVEL_UNKNOWN = "UNKNOWN";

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

    // Asks AndroidKeyStore what it actually knows about the key. A verification failure is
    // reported as UNKNOWN / known=false; it is never treated as evidence of hardware backing.
    private void putSecurityInfo(JSObject target, SecretKey key) {
        boolean hardwareBacked = false;
        boolean known = false;
        String securityLevel = LEVEL_UNKNOWN;
        try {
            SecretKeyFactory factory = SecretKeyFactory.getInstance(key.getAlgorithm(), KEYSTORE_PROVIDER);
            KeyInfo keyInfo = (KeyInfo) factory.getKeySpec(key, KeyInfo.class);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                // Android 12+ exposes the exact security level of the key.
                int level = keyInfo.getSecurityLevel();
                if (level == KeyProperties.SECURITY_LEVEL_STRONGBOX) {
                    hardwareBacked = true;
                    known = true;
                    securityLevel = LEVEL_STRONGBOX;
                } else if (level == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT) {
                    hardwareBacked = true;
                    known = true;
                    securityLevel = LEVEL_TRUSTED_ENVIRONMENT;
                } else if (level == KeyProperties.SECURITY_LEVEL_SOFTWARE) {
                    hardwareBacked = false;
                    known = true;
                    securityLevel = LEVEL_SOFTWARE;
                }
                // SECURITY_LEVEL_UNKNOWN_SECURE_LEVEL (or any newer value) stays UNKNOWN.
            } else {
                // Android 7-11: KeyInfo only answers whether the key lives in secure hardware,
                // which can distinguish a TEE from software but not StrongBox (it did not exist).
                known = true;
                hardwareBacked = keyInfo.isInsideSecureHardware();
                securityLevel = hardwareBacked ? LEVEL_TRUSTED_ENVIRONMENT : LEVEL_SOFTWARE;
            }
        } catch (Exception ignored) {
            hardwareBacked = false;
            known = false;
            securityLevel = LEVEL_UNKNOWN;
        }
        target.put("hardwareBacked", hardwareBacked);
        target.put("securityLevel", securityLevel);
        target.put("hardwareBackedKnown", known);
    }

    @PluginMethod
    public void encrypt(PluginCall call) {
        String plaintext = call.getString("plaintext");
        if (plaintext == null) {
            call.reject("plaintext is required");
            return;
        }
        try {
            SecretKey key = getOrCreateKey();
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, key);
            byte[] iv = cipher.getIV();
            byte[] ciphertext = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            // Packed layout: [iv length (1 byte)][iv][ciphertext+tag]
            byte[] packed = new byte[1 + iv.length + ciphertext.length];
            packed[0] = (byte) iv.length;
            System.arraycopy(iv, 0, packed, 1, iv.length);
            System.arraycopy(ciphertext, 0, packed, 1 + iv.length, ciphertext.length);
            JSObject result = new JSObject();
            result.put("ciphertext", Base64.encodeToString(packed, Base64.NO_WRAP));
            putSecurityInfo(result, key);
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
            SecretKey key = getOrCreateKey();
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(
                    Cipher.DECRYPT_MODE,
                    key,
                    new GCMParameterSpec(GCM_TAG_BITS, packed, 1, ivLength));
            byte[] plaintext = cipher.doFinal(packed, 1 + ivLength, packed.length - 1 - ivLength);
            JSObject result = new JSObject();
            result.put("plaintext", new String(plaintext, StandardCharsets.UTF_8));
            putSecurityInfo(result, key);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("keystore decrypt failed", error);
        }
    }

    /**
     * Arm/remove a production task reminder on the native setAlarmClock path.
     * Kept on this already-registered plugin so MainActivity needs no change. The
     * standalone VeloxAlarmPlugin mirrors it for the 10-second diagnostic button.
     */
    @PluginMethod
    public void scheduleAlarm(PluginCall call) {
        try {
            Integer idValue = call.getInt("id");
            // Accept epoch-millis trigger times as double (JS numbers exceed int range).
            Double atValue = call.getDouble("atMs");
            if (idValue == null || atValue == null) {
                call.reject("id and atMs are required");
                return;
            }
            String title = call.getString("title", "Velox AI");
            String body = call.getString("body", "");
            long atMs = atValue.longValue();
            boolean ok = VeloxAlarmScheduler.scheduleExactAlarm(getContext(), idValue, atMs, title, body);
            if (!ok) {
                call.reject("scheduleAlarm failed");
                return;
            }
            JSObject result = new JSObject();
            result.put("id", idValue);
            result.put("atMs", atMs);
            result.put("scheduled", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("scheduleAlarm failed: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void cancelAlarm(PluginCall call) {
        Integer idValue = call.getInt("id");
        if (idValue == null) {
            call.reject("id is required");
            return;
        }
        try {
            boolean ok = VeloxAlarmScheduler.cancelExactAlarm(getContext(), idValue);
            JSObject result = new JSObject();
            result.put("id", idValue);
            result.put("cancelled", ok);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("cancelAlarm failed: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void getSecurityInfo(PluginCall call) {
        JSObject info = new JSObject();
        try {
            putSecurityInfo(info, getOrCreateKey());
        } catch (Exception error) {
            // Unable to create or inspect the key: honest UNKNOWN, never hardware-backed.
            info.put("hardwareBacked", false);
            info.put("securityLevel", LEVEL_UNKNOWN);
            info.put("hardwareBackedKnown", false);
        }
        call.resolve(info);
    }
}
