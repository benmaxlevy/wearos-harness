package com.wearosharness.auth

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import org.json.JSONException
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import kotlinx.coroutines.flow.Flow
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Android Keystore-backed [DeviceCredentialStore] encrypting credentials with AES-256-GCM
 * and persisting ciphertext in app-private [SharedPreferences].
 *
 * Keys are generated with `setUserAuthenticationRequired(false)` so `WorkManager` can
 * read credentials during background sync without interactive lock-screen prompts.
 */
class KeystoreDeviceCredentialStore(
    context: Context,
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
    prefsName: String = DEFAULT_PREFS_NAME,
) : DeviceCredentialStore {

    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(prefsName, Context.MODE_PRIVATE)

    private val lock = Any()

    override val changes: Flow<Unit> = preferenceChanges(prefs)

    override fun getCredential(): StoredDeviceCredential? = synchronized(lock) {
        val state = readStateLocked() ?: return null
        if (state.authPaused) return null
        return state.credential
    }

    override fun isAuthPaused(): Boolean = synchronized(lock) {
        readStateLocked()?.authPaused ?: false
    }

    override fun getLastUserId(): String? = synchronized(lock) {
        readStateLocked()?.lastUserId
    }

    override fun saveCredential(credential: StoredDeviceCredential) = synchronized(lock) {
        writeStateLocked(
            PersistedAuthState(
                credential = credential,
                authPaused = false,
                lastUserId = credential.userId,
            ),
        )
    }

    override fun markAuthRevoked() = synchronized(lock) {
        val existingLastUser = readStateLocked()?.let { it.credential?.userId ?: it.lastUserId }
        writeStateLocked(
            PersistedAuthState(
                credential = null,
                authPaused = true,
                lastUserId = existingLastUser,
            ),
        )
    }

    override fun clearAll() = synchronized(lock) {
        prefs.edit().remove(KEY_ENCRYPTED_PAYLOAD).apply()
    }

    private fun readStateLocked(): PersistedAuthState? {
        val encoded = prefs.getString(KEY_ENCRYPTED_PAYLOAD, null) ?: return null
        val parts = encoded.split(":", limit = 2)
        if (parts.size != 2) {
            clearAll()
            return null
        }

        return try {
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val ciphertext = Base64.decode(parts[1], Base64.NO_WRAP)
            val key = getOrCreateSecretKey()
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
            val plaintext = cipher.doFinal(ciphertext)
            decodePayload(String(plaintext, StandardCharsets.UTF_8))
        } catch (_: GeneralSecurityException) {
            clearAll()
            null
        } catch (_: IllegalArgumentException) {
            clearAll()
            null
        } catch (_: JSONException) {
            clearAll()
            null
        }
    }

    private fun writeStateLocked(state: PersistedAuthState) {
        val key = getOrCreateSecretKey()
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val plaintext = encodePayload(state).toByteArray(StandardCharsets.UTF_8)
        val ciphertext = cipher.doFinal(plaintext)
        val ivB64 = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
        val ctB64 = Base64.encodeToString(ciphertext, Base64.NO_WRAP)
        prefs.edit().putString(KEY_ENCRYPTED_PAYLOAD, "$ivB64:$ctB64").commit()
    }

    private fun getOrCreateSecretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(keyAlias, null) as? SecretKey
        if (existing != null) return existing

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                return generateKey(useStrongBox = true)
            } catch (_: StrongBoxUnavailableException) {
                // Fall back to TEE-backed AndroidKeyStore key when StrongBox is unavailable.
            } catch (_: ProviderException) {
                // Some devices throw ProviderException instead of StrongBoxUnavailableException.
            }
        }
        return generateKey(useStrongBox = false)
    }

    private fun generateKey(useStrongBox: Boolean): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val specBuilder = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(AES_KEY_SIZE_BITS)
            .setRandomizedEncryptionRequired(true)
            .setUserAuthenticationRequired(false)

        if (useStrongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            specBuilder.setIsStrongBoxBacked(true)
        }

        generator.init(specBuilder.build())
        return generator.generateKey()
    }

    private data class PersistedAuthState(
        val credential: StoredDeviceCredential?,
        val authPaused: Boolean,
        val lastUserId: String?,
    )

    private fun encodePayload(state: PersistedAuthState): String {
        val root = JSONObject()
        root.put("auth_paused", state.authPaused)
        if (state.lastUserId != null) {
            root.put("last_user_id", state.lastUserId)
        }
        val cred = state.credential
        if (cred != null) {
            root.put(
                "credential",
                JSONObject().apply {
                    put("device_token", cred.deviceToken)
                    put("user_id", cred.userId)
                    put("device_id", cred.deviceId)
                    put("label", cred.label)
                    put("linked_at_iso", cred.linkedAtIso)
                },
            )
        }
        return root.toString()
    }

    private fun decodePayload(json: String): PersistedAuthState {
        val root = JSONObject(json)
        val authPaused = root.optBoolean("auth_paused", false)
        val lastUserId = root.optString("last_user_id", "").takeIf { it.isNotEmpty() }
        val credJson = root.optJSONObject("credential")
        val credential = if (credJson != null) {
            val token = credJson.optString("device_token", "")
            val userId = credJson.optString("user_id", "")
            val deviceId = credJson.optString("device_id", "")
            val label = credJson.optString("label", "")
            val linkedAtIso = credJson.optString("linked_at_iso", "")
            if (token.isNotEmpty() && userId.isNotEmpty() && deviceId.isNotEmpty()) {
                StoredDeviceCredential(
                    deviceToken = token,
                    userId = userId,
                    deviceId = deviceId,
                    label = label,
                    linkedAtIso = linkedAtIso,
                )
            } else {
                null
            }
        } else {
            null
        }
        return PersistedAuthState(
            credential = credential,
            authPaused = authPaused,
            lastUserId = lastUserId ?: credential?.userId,
        )
    }

    companion object {
        const val DEFAULT_KEY_ALIAS = "wearos_harness_device_key"
        private const val DEFAULT_PREFS_NAME = "wearos_harness_auth"
        fun forEndpoint(context: Context, normalizedEndpoint: String): KeystoreDeviceCredentialStore {
            val digest = java.security.MessageDigest.getInstance("SHA-256").digest(normalizedEndpoint.toByteArray())
                .take(12).joinToString("") { "%02x".format(it) }
            return KeystoreDeviceCredentialStore(context, "${DEFAULT_KEY_ALIAS}_$digest", "${DEFAULT_PREFS_NAME}_$digest")
        }
        private const val KEY_ENCRYPTED_PAYLOAD = "encrypted_credential_payload"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val AES_KEY_SIZE_BITS = 256
        private const val GCM_TAG_BITS = 128
    }
}
