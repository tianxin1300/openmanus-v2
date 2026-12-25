function derLength(size) {
  if (size < 128) return new Uint8Array([size]);
  const bytes = [];
  while (size > 0) { bytes.unshift(size & 255); size >>>= 8; }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}
function der(tag, value) {
  return new Uint8Array([tag, ...derLength(value.length), ...value]);
}
function concat(...parts) {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}
export function privateKeyBytes(pem) {
  const text = String(pem || "").replace(/\\n/g, "\n").trim();
  const match = /-----BEGIN (RSA PRIVATE KEY|PRIVATE KEY)-----([\s\S]+?)-----END \1-----/.exec(text);
  const encoded = match ? match[2] : text;
  if (!match && !/^[A-Za-z0-9+/=\s]+$/.test(encoded)) throw new Error("github_app_private_key_invalid");
  const raw = Uint8Array.from(atob(encoded.replace(/\s/g, "")), (char) => char.charCodeAt(0));
  if (!match || match[1] === "PRIVATE KEY") return raw;
  const algorithm = new Uint8Array([0x30,0x0d,0x06,0x09,0x2a,0x86,0x48,0x86,0xf7,0x0d,0x01,0x01,0x01,0x05,0x00]);
  return der(0x30, concat(der(0x02, new Uint8Array([0])), algorithm, der(0x04, raw)));
}
