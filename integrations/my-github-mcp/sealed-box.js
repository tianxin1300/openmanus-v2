import sodium from "libsodium-wrappers-sumo";

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}={0,2}|[A-Za-z0-9+/]{3}=?|)?$/;

export async function sealSecret(secretValue, base64PublicKey) {
  if (typeof secretValue !== "string" || secretValue.length === 0) {
    throw new Error("github_secret_value_required");
  }
  if (typeof base64PublicKey !== "string" || !base64PublicKey || !BASE64_RE.test(base64PublicKey)) {
    throw new Error("github_public_key_invalid");
  }

  try {
    await sodium.ready;
    const unpaddedKey = base64PublicKey.replace(/=+$/, "");
    const normalizedKey = unpaddedKey + "=".repeat((4 - (unpaddedKey.length % 4)) % 4);
    const publicKey = sodium.from_base64(normalizedKey, sodium.base64_variants.ORIGINAL);
    if (publicKey.length !== sodium.crypto_box_PUBLICKEYBYTES) {
      throw new Error("github_public_key_invalid_length");
    }
    const plaintext = sodium.from_string(secretValue);
    const sealed = sodium.crypto_box_seal(plaintext, publicKey);
    if (sealed.length !== plaintext.length + sodium.crypto_box_SEALBYTES) {
      throw new Error("github_sealed_box_output_invalid");
    }
    const encoded = sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
    if (!encoded || encoded === secretValue) throw new Error("github_sealed_box_output_invalid");
    return encoded;
  } catch {
    // Never return plaintext or attempt a weaker encryption fallback.
    throw new Error("github_secret_encryption_failed");
  }
}
