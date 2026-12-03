const { randomBytes } = require("crypto");
const { proto, prepareWAMessageMedia } = require("@whiskeysockets/baileys");
const { log } = require("./logger");

const SOUND_STICKER_AUDIO = Symbol("soundStickerAudio");
const MEDIA_DOMAIN_E2EE = Symbol("soundStickerMediaDomainE2ee");

// WhatsApp marks sound-sticker audio with ContextInfo.74 { MediaDomainInfo: { 1: E2EE, 2: e2EeMediaKey } }.
// Installed WAProto predates that field, so append it at encode time.
{
  const ContextInfo = proto.ContextInfo;
  const encode = ContextInfo.encode;
  const mediaDomainBytes = (mediaKey) => Buffer.concat([
    Buffer.from([8, 1]),
    ...(mediaKey && mediaKey.length ? [bytesField(2, Buffer.from(mediaKey))] : []),
  ]);
  ContextInfo.encode = function (message, writer) {
    const domainKey = message?.[MEDIA_DOMAIN_E2EE];
    if (writer) {
      const result = encode.call(this, message, writer);
      if (domainKey) writer.uint32(74 * 8 + 2).bytes(mediaDomainBytes(domainKey === true ? null : domainKey));
      return result;
    }
    const result = encode.call(this, message);
    if (domainKey) result.uint32(74 * 8 + 2).bytes(mediaDomainBytes(domainKey === true ? null : domainKey));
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

function readVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length) {
    const byte = buf[i++];
    value += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return [value, i];
    shift += 7;
    if (shift > 56) return null;
  }
  return null;
}

function parseWireFields(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const tagRes = readVarint(buf, i);
    if (!tagRes) return null;
    const [tag, afterTag] = tagRes;
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (field <= 0) return null;
    if (wire === 0) {
      const valRes = readVarint(buf, afterTag);
      if (!valRes) return null;
      out.push({ field, wire, value: valRes[0] });
      i = valRes[1];
    } else if (wire === 1) {
      if (afterTag + 8 > buf.length) return null;
      out.push({ field, wire, value: buf.subarray(afterTag, afterTag + 8) });
      i = afterTag + 8;
    } else if (wire === 2) {
      const lenRes = readVarint(buf, afterTag);
      if (!lenRes) return null;
      const [len, afterLen] = lenRes;
      if (afterLen + len > buf.length) return null;
      out.push({ field, wire, value: buf.subarray(afterLen, afterLen + len) });
      i = afterLen + len;
    } else if (wire === 5) {
      if (afterTag + 4 > buf.length) return null;
      out.push({ field, wire, value: buf.subarray(afterTag, afterTag + 4) });
      i = afterTag + 4;
    } else {
      return null;
    }
  }
  return out;
}

function summarizeWire(buf, depth = 0) {
  const list = parseWireFields(buf);
  if (!list) return `<bytes:${buf.length}>`;
  return list.map(({ field, wire, value }) => {
    if (wire === 0) return { f: field, v: value };
    if (wire !== 2) return { f: field, w: wire, len: value.length };
    if (depth < 5) {
      const nested = parseWireFields(value);
      if (nested && nested.length > 0 && nested.every((item) => item.field <= 200)) {
        const text = value.toString("utf8");
        const isPrintableText =
          value.length > 0 &&
          /^[\x20-\x7e\u00a0-\uffff]+$/.test(text) &&
          (text.startsWith("http") || text.startsWith("/") || text.includes("/"));
        if (!isPrintableText) {
          return { f: field, sub: summarizeWire(value, depth + 1) };
        }
      }
    }
    const text = value.toString("utf8");
    const isAscii = value.length > 0 && value.length <= 80 && /^[\x20-\x7e]+$/.test(text);
    if (isAscii && !text.startsWith("http") && !text.startsWith("/")) {
      return { f: field, s: text };
    }
    return { f: field, len: value.length };
  });
}

function inspectIncomingSoundSticker(rawBytes) {
  if (!rawBytes || rawBytes.length < 4) return null;
  const top = parseWireFields(rawBytes);
  if (!top) return null;
  const f134 = top.find((item) => item.field === 134 && item.wire === 2);
  const f26 = top.find((item) => item.field === 26 && item.wire === 2);
  if (f134) {
    return {
      topFields: top.map((item) => item.field),
      f134: summarizeWire(f134.value, 0),
    };
  }
  if (f26) {
    const stickerFields = parseWireFields(f26.value);
    if (stickerFields?.some((item) => item.field === 26 && item.wire === 2)) {
      return {
        topFields: top.map((item) => item.field),
        f26: summarizeWire(f26.value, 0),
      };
    }
  }
  return null;
}

// WhatsApp sound sticker wire format:
// Message.134 { 1 { 26: StickerMessage + StickerMessage.24=0 + StickerMessage.26: AudioMessage } }
function soundStickerPayload(stickerMessage, audioMessage) {
  const audioWithDomain = {
    ...audioMessage,
    contextInfo: {
      ...(audioMessage.contextInfo || {}),
      [MEDIA_DOMAIN_E2EE]: audioMessage.mediaKey?.length ? audioMessage.mediaKey : true,
    },
  };
  const stickerBytes = proto.Message.StickerMessage.encode(stickerMessage).finish();
  const audioBytes = proto.Message.AudioMessage.encode(audioWithDomain).finish();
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
  const decode = Message.decode;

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

  Message.decode = function (reader, length) {
    if (process.env.DEBUG_SOUND_STICKER === "1") {
      try {
        const rawBytes = reader instanceof Uint8Array
          ? Buffer.from(reader.buffer, reader.byteOffset, length ?? reader.byteLength)
          : reader?.buf
            ? Buffer.from(
                reader.buf.buffer,
                reader.buf.byteOffset + reader.pos,
                length === undefined ? reader.len - reader.pos : length,
              )
            : null;
        const summary = inspectIncomingSoundSticker(rawBytes);
        if (summary) {
          log("INFO", "SOUND_STICKER_INCOMING", JSON.stringify(summary));
        }
      } catch {
        // Never interfere with normal decoding.
      }
    }
    return decode.call(this, reader, length);
  };

  Message.__soundStickerPatched = true;
}

async function uploadAudio(sock, buffer, options = {}) {
  const { audioMessage } = await prepareWAMessageMedia(
    {
      audio: buffer,
      mimetype: "audio/ogg; codecs=opus",
      seconds: options.soundStickerSeconds || 16,
      ...(options.soundStickerWaveform
        ? { waveform: Buffer.from(options.soundStickerWaveform, "base64") }
        : {}),
    },
    { upload: sock.waUploadToServer },
  );
  delete audioMessage.ptt;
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
        isAvatar: false,
        isAiSticker: false,
        isLottie: false,
        accessibilityLabel: "",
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
  inspectIncomingSoundSticker,
  install,
  uploadAudio,
  sendSoundSticker,
};
