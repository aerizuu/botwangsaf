const { randomBytes } = require("crypto");
const { proto, prepareWAMessageMedia } = require("@whiskeysockets/baileys");

const SOUND_STICKER_AUDIO = Symbol("soundStickerAudio");
const MEDIA_DOMAIN_E2EE = Symbol("soundStickerMediaDomainE2ee");

// WhatsApp marks sound-sticker media with ContextInfo.74 { MediaDomainInfo.1 = E2EE }.
// Installed WAProto predates that field, so append it at encode time.
{
  const ContextInfo = proto.ContextInfo;
  const encode = ContextInfo.encode;
  ContextInfo.encode = function (message, writer) {
    if (writer) {
      const result = encode.call(this, message, writer);
      if (message?.[MEDIA_DOMAIN_E2EE]) writer.uint32(74 * 8 + 2).bytes(Buffer.from([8, 1]));
      return result;
    }
    const result = encode.call(this, message);
    if (message?.[MEDIA_DOMAIN_E2EE]) result.uint32(74 * 8 + 2).bytes(Buffer.from([8, 1]));
    return result;
  };
}

function encodeVarint(value) {
  let num = Number(value);
  const bytes = [];
  do {
    let byte = num % 128;
    num = Math.floor(num / 128);
    if (num > 0) byte |= 0x80;
    bytes.push(byte);
  } while (num > 0);
  return Buffer.from(bytes);
}

function bytesField(field, bytes) {
  return Buffer.concat([
    encodeVarint(field * 8 + 2),
    encodeVarint(bytes.length),
    bytes,
  ]);
}

function varintField(field, value) {
  return Buffer.concat([
    encodeVarint(field * 8),
    encodeVarint(value),
  ]);
}

// WhatsApp sound sticker wire format:
// Message.134 { 1 { 26: StickerMessage + StickerMessage.24=0 + StickerMessage.26: AudioMessage } }
function soundStickerPayload(stickerMessage, audioMessage) {
  const withDomain = (media) => ({
    ...media,
    contextInfo: { ...(media.contextInfo || {}), [MEDIA_DOMAIN_E2EE]: true },
  });
  const stickerBytes = proto.Message.StickerMessage.encode(withDomain(stickerMessage)).finish();
  const audioBytes = proto.Message.AudioMessage.encode(withDomain(audioMessage)).finish();
  const sticker = Buffer.concat([
    stickerBytes,
    varintField(24, 0),
    bytesField(26, audioBytes),
  ]);
  return bytesField(1, bytesField(26, sticker));
}

function soundStickerField(stickerMessage, audioMessage) {
  return bytesField(134, soundStickerPayload(stickerMessage, audioMessage));
}

function install() {
  const Message = proto.Message;
  if (Message.__soundStickerPatched) return;
  const encode = Message.encode;

  Message.encode = function (message, writer) {
    const audio = message?.[SOUND_STICKER_AUDIO];
    if (!audio || !message.stickerMessage) {
      return encode.call(this, message, writer);
    }

    const { stickerMessage, ...rest } = message;
    const payload = soundStickerPayload(stickerMessage, audio);
    const target = encode.call(this, rest, writer);
    target.uint32(134 * 8 + 2).bytes(payload);
    return target;
  };
  Message.__soundStickerPatched = true;
}

async function uploadAudio(sock, buffer, options = {}) {
  const { audioMessage } = await prepareWAMessageMedia(
    {
      audio: buffer,
      mimetype: "audio/ogg; codecs=opus",
      ptt: true,
      seconds: options.soundStickerSeconds || 16,
      ...(options.soundStickerWaveform
        ? { waveform: Buffer.from(options.soundStickerWaveform, "base64") }
        : {}),
    },
    { upload: sock.waUploadToServer },
  );
  return audioMessage;
}

async function sendSoundSticker(sock, jid, stickerBuffer, audioBuffer, options = {}) {
  const isAnimated = Buffer.isBuffer(stickerBuffer) && stickerBuffer.includes("ANIM");
  const [stickerMessage, audioMessage] = await Promise.all([
    prepareWAMessageMedia(
      {
        sticker: stickerBuffer,
        isAnimated,
        width: 512,
        height: 512,
        stickerSentTs: Date.now(),
      },
      { upload: sock.waUploadToServer },
    ).then(({ stickerMessage: sticker }) => sticker),
    uploadAudio(sock, audioBuffer, options),
  ]);

  const message = proto.Message.create({ stickerMessage });
  message[SOUND_STICKER_AUDIO] = audioMessage;
  const messageId = options.messageId || randomBytes(16).toString("hex").toUpperCase();
  await sock.relayMessage(jid, message, { messageId });
  return { key: { remoteJid: jid, id: messageId, fromMe: true } };
}

module.exports = {
  SOUND_STICKER_AUDIO,
  soundStickerPayload,
  soundStickerField,
  install,
  uploadAudio,
  sendSoundSticker,
};
