const { proto, prepareWAMessageMedia } = require("@whiskeysockets/baileys");

const SOUND_STICKER_AUDIO = Symbol("soundStickerAudio");
const pendingAudio = new Map();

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

function tag(field, wireType) {
  return encodeVarint(field * 8 + wireType);
}

function bytesField(field, bytes) {
  return Buffer.concat([tag(field, 2), encodeVarint(bytes.length), bytes]);
}

function varintField(field, value) {
  return Buffer.concat([tag(field, 0), encodeVarint(value)]);
}

// WA sound sticker wire format (confirmed from real clients):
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
    if (!audio || !message.stickerMessage) return encode.call(this, message, writer);

    const { stickerMessage, ...rest } = message;
    const base = encode.call(this, rest).finish();
    const bytes = Buffer.concat([base, soundStickerField(stickerMessage, audio)]);
    if (writer) {
      writer.bytes(bytes);
      return writer;
    }
    return { finish: () => bytes };
  };
  Message.__soundStickerPatched = true;
}

async function uploadAudio(sock, buffer) {
  const { audioMessage } = await prepareWAMessageMedia(
    {
      audio: buffer,
      mimetype: "audio/ogg; codecs=opus",
      ptt: false,
      seconds: 5,
    },
    { upload: sock.waUploadToServer },
  );
  return audioMessage;
}

function patchMessageBeforeSending(message) {
  const audio = pendingAudio.get(message?.key?.id);
  if (audio && message?.message && !message.message[SOUND_STICKER_AUDIO]) {
    message.message[SOUND_STICKER_AUDIO] = audio;
  }
  return message;
}

async function sendSoundSticker(sock, jid, stickerBuffer, audioBuffer, options = {}) {
  const messageId = require("crypto").randomBytes(16).toString("hex");
  pendingAudio.set(messageId, await uploadAudio(sock, audioBuffer));
  try {
    const { soundStickerAudio, ...sendOptions } = options;
    return await sock.sendMessage(jid, { sticker: stickerBuffer }, { ...sendOptions, messageId });
  } finally {
    pendingAudio.delete(messageId);
  }
}

module.exports = {
  SOUND_STICKER_AUDIO,
  soundStickerField,
  install,
  uploadAudio,
  patchMessageBeforeSending,
  sendSoundSticker,
};
