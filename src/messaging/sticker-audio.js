const { proto } = require("@whiskeysockets/baileys");

const AUDIO_FIELD_NUMBER = 26;
const AUDIO_FIELD_TAG = (AUDIO_FIELD_NUMBER << 3) | 2;
const pendingAudio = new Map();
const PATCHED = Symbol.for("nectarbot.stickerAudioPatch");

const hashKey = (hash) => Buffer.from(hash).toString("base64");

function attachAudio(stickerHash, encodedAudioMessage) {
  const key = hashKey(stickerHash);
  const existing = pendingAudio.get(key);
  pendingAudio.set(key, {
    bytes: encodedAudioMessage,
    count: (existing?.count || 0) + 1,
  });
}

function detachAudio(stickerHash) {
  const key = hashKey(stickerHash);
  const existing = pendingAudio.get(key);
  if (!existing) return;
  if (existing.count <= 1) {
    pendingAudio.delete(key);
    return;
  }
  existing.count -= 1;
}

function installStickerAudioPatch() {
  const stickerProto = proto.Message.StickerMessage;
  if (stickerProto.encode[PATCHED]) return;
  const originalEncode = stickerProto.encode;

  function encodeWithAudio(message, writer) {
    const result = originalEncode.call(this, message, writer);
    if (message?.fileSha256) {
      const entry = pendingAudio.get(hashKey(message.fileSha256));
      if (entry?.bytes) result.uint32(AUDIO_FIELD_TAG).bytes(entry.bytes);
    }
    return result;
  }

  encodeWithAudio[PATCHED] = true;
  stickerProto.encode = encodeWithAudio;
}

module.exports = { AUDIO_FIELD_NUMBER, AUDIO_FIELD_TAG, attachAudio, detachAudio, installStickerAudioPatch };
