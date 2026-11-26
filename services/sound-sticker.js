const { randomBytes } = require("crypto");
const { proto, prepareWAMessageMedia } = require("@whiskeysockets/baileys");

const SOUND_STICKER_AUDIO = Symbol("soundStickerAudio");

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
function soundStickerField(stickerMessage, audioMessage) {
  const stickerBytes = proto.Message.StickerMessage.encode(stickerMessage).finish();
  const audioBytes = proto.Message.AudioMessage.encode(audioMessage).finish();
  const sticker = Buffer.concat([
    stickerBytes,
    varintField(24, 0),
    bytesField(26, audioBytes),
  ]);
  return bytesField(134, bytesField(1, bytesField(26, sticker)));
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
    const extra = soundStickerField(stickerMessage, audio);
    if (writer) {
      // Nested encodes (deviceSentMessage) pass a forked writer; write tagged fields.
      encode.call(this, rest, writer);
      writer.uint32(134 * 8 + 2).bytes(extra);
      return writer;
    }
    const base = encode.call(this, rest).finish();
    return { finish: () => Buffer.concat([base, extra]) };
  };
  Message.__soundStickerPatched = true;
}

async function uploadAudio(sock, buffer, options = {}) {
  const { audioMessage } = await prepareWAMessageMedia(
    {
      audio: buffer,
      mimetype: "audio/ogg; codecs=opus",
      ptt: false,
      seconds: options.soundStickerSeconds || 5,
      ...(options.soundStickerWaveform
        ? { waveform: Buffer.from(options.soundStickerWaveform, "base64") }
        : {}),
    },
    { upload: sock.waUploadToServer },
  );
  return audioMessage;
}

async function sendSoundSticker(sock, jid, stickerBuffer, audioBuffer, options = {}) {
  const [stickerMessage, audioMessage] = await Promise.all([
    prepareWAMessageMedia(
      { sticker: stickerBuffer },
      { upload: sock.waUploadToServer },
    ).then(({ stickerMessage: sticker }) => sticker),
    uploadAudio(sock, audioBuffer, options),
  ]);

  const message = proto.Message.create({ stickerMessage });
  message[SOUND_STICKER_AUDIO] = audioMessage;
  const messageId = options.messageId || randomBytes(16).toString("hex");
  await sock.relayMessage(jid, message, { messageId });
  return { key: { remoteJid: jid, id: messageId, fromMe: true } };
}

module.exports = {
  SOUND_STICKER_AUDIO,
  soundStickerField,
  install,
  uploadAudio,
  sendSoundSticker,
};
