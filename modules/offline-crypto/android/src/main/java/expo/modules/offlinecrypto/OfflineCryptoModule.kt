package expo.modules.offlinecrypto

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private const val KEY_ALIAS = "water_management_offline_payload_v1"
private const val ANDROID_KEY_STORE = "AndroidKeyStore"
private const val TRANSFORMATION = "AES/GCM/NoPadding"
private const val FORMAT_VERSION = "v1"
private const val GCM_TAG_BITS = 128
private const val MAX_PAYLOAD_BYTES = 1024 * 1024

class OfflineCryptoModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OfflineCrypto")

    AsyncFunction("encrypt") { plaintext: String ->
      val bytes = plaintext.toByteArray(StandardCharsets.UTF_8)
      require(bytes.size <= MAX_PAYLOAD_BYTES) {
        "Offline payload exceeds the 1 MiB encryption limit."
      }

      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
      val ciphertext = cipher.doFinal(bytes)
      val iv = cipher.iv

      require(iv.size == 12) { "Android Keystore returned an unexpected AES-GCM IV length." }
      val encodedIv = Base64.encodeToString(iv, Base64.NO_WRAP)
      val encodedCiphertext = Base64.encodeToString(ciphertext, Base64.NO_WRAP)
      "$FORMAT_VERSION:$encodedIv:$encodedCiphertext"
    }

    AsyncFunction("decrypt") { payload: String ->
      val parts = payload.split(":", limit = 3)
      require(parts.size == 3 && parts[0] == FORMAT_VERSION) {
        "Unsupported or malformed offline ciphertext format."
      }

      val iv = Base64.decode(parts[1], Base64.NO_WRAP)
      val ciphertext = Base64.decode(parts[2], Base64.NO_WRAP)
      require(iv.size == 12) { "Offline ciphertext contains an invalid AES-GCM IV." }
      require(ciphertext.size <= MAX_PAYLOAD_BYTES + 32) {
        "Offline ciphertext exceeds the supported size limit."
      }

      val cipher = Cipher.getInstance(TRANSFORMATION)
      cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
      val plaintext = cipher.doFinal(ciphertext)
      require(plaintext.size <= MAX_PAYLOAD_BYTES) {
        "Decrypted offline payload exceeds the 1 MiB size limit."
      }
      String(plaintext, StandardCharsets.UTF_8)
    }
  }

  private fun getOrCreateKey(): SecretKey {
    val keyStore = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
    val existing = keyStore.getKey(KEY_ALIAS, null)
    if (existing is SecretKey) return existing

    val generator = KeyGenerator.getInstance(
      KeyProperties.KEY_ALGORITHM_AES,
      ANDROID_KEY_STORE,
    )
    val spec = KeyGenParameterSpec.Builder(
      KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
    )
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setRandomizedEncryptionRequired(true)
      .setKeySize(256)
      .build()

    generator.init(spec)
    return generator.generateKey()
  }
}
