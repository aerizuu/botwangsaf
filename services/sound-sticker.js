const { isAnimatedWebp, normalizeMessageContent, proto } = require("@whiskeysockets/baileys");

function install() {
  // Baileys 7.3+ supports audioStickerMessage (field 134) natively in WAProto.
}

function inspectIncomingSoundSticker(rawMessage) {
  const message = rawMessage instanceof Uint8Array
    ? proto.Message.decode(rawMessage)
    : rawMessage;
  if (!message?.audioStickerMessage) return null;
  const unwrapped = normalizeMessageContent(message);
  const sticker = unwrapped?.stickerMessage;
  if (!sticker?.audioMessage) return null;
  return {
    isAnimated: Boolean(sticker.isAnimated),
    width: sticker.width ?? null,
    height: sticker.height ?? null,
    mimetype: sticker.mimetype ?? null,
    audioMimetype: sticker.audioMessage.mimetype ?? null,
    audioSeconds: sticker.audioMessage.seconds ?? null,
    hasStreamingSidecar: Boolean(sticker.audioMessage.streamingSidecar?.length),
  };
}

function buildSoundStickerPayload(stickerBuffer, audioBuffer) {
  return {
    sticker: stickerBuffer,
    sound: audioBuffer,
    isAnimated: isAnimatedWebp(stickerBuffer),
    width: 512,
    height: 512,
    stickerSentTs: Date.now(),
    isAvatar: false,
    isAiSticker: false,
    isLottie: false,
    accessibilityLabel: "",
  };
}

async function sendSoundSticker(sock, jid, stickerBuffer, audioBuffer, options = {}) {
  const {
    soundStickerAudio,
    soundStickerWaveform,
    soundStickerSeconds,
    sendMediaAsSticker,
    stickerName,
    stickerAuthor,
    ...sendOptions
  } = options;

  return sock.sendMessage(
    jid,
    buildSoundStickerPayload(stickerBuffer, audioBuffer),
    sendOptions,
  );
}

module.exports = {
  install,
  inspectIncomingSoundSticker,
  buildSoundStickerPayload,
  sendSoundSticker,
};
