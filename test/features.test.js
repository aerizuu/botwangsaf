const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Image } = require("node-webpmux");
const { generateWAMessage, normalizeMessageContent, proto } = require("@whiskeysockets/baileys");
const soundSticker = require(path.join(__dirname, "..", "services", "sound-sticker"));

const stiker = require(path.join(__dirname, "..", "commands", "stiker"));
const stikeraudio = require(path.join(__dirname, "..", "commands", "stikeraudio"));

function readVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let i = offset;
  for (;;) {
    const byte = buf[i++];
    value += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return [value, i];
    shift += 7;
  }
}

function fields(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const [tag, afterTag] = readVarint(buf, i);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 2) {
      const [len, afterLen] = readVarint(buf, afterTag);
      out.push({ field, wire, value: buf.subarray(afterLen, afterLen + len) });
      i = afterLen + len;
    } else if (wire === 0) {
      const [value, afterValue] = readVarint(buf, afterTag);
      out.push({ field, wire, value });
      i = afterValue;
    } else {
      throw new Error(`unexpected wire type ${wire}`);
    }
  }
  return out;
}

function makeOggOpus() {
  const oggCrc = (page) => {
    let crc = 0;
    for (let i = 0; i < page.length; i++) {
      const c = (crc >>> 24) ^ (i >= 22 && i < 26 ? 0 : page[i]);
      let r = c << 24;
      for (let b = 0; b < 8; b++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      crc = ((crc << 8) ^ r) >>> 0;
    }
    return crc;
  };
  const makePage = (headerType, granule, serial, seq, payload) => {
    const buf = Buffer.alloc(28 + payload.length);
    buf.write("OggS", 0, "latin1");
    buf[5] = headerType;
    buf.writeUInt32LE(granule >>> 0, 6);
    buf.writeUInt32LE(serial, 14);
    buf.writeUInt32LE(seq, 18);
    buf[26] = 1;
    buf[27] = payload.length;
    payload.copy(buf, 28);
    buf.writeUInt32LE(oggCrc(buf), 22);
    return buf;
  };
  const opusHead = Buffer.alloc(19);
  opusHead.write("OpusHead", 0, "latin1");
  opusHead[8] = 1;
  opusHead[9] = 1;
  opusHead.writeUInt16LE(312, 10);
  opusHead.writeUInt32LE(48000, 12);
  const opusTags = Buffer.from("OpusTags\x04\x00\x00\x00test\x00\x00\x00\x00", "latin1");
  return Buffer.concat([
    makePage(0x02, 0, 1, 0, opusHead),
    makePage(0x00, 0, 1, 1, opusTags),
    makePage(0x04, 48000 * 3 + 312, 1, 2, Buffer.from([0xf8, 0xff, 0xfe])),
  ]);
}

async function makeAnimatedWebpBuffer({ withAlphaFlag = false } = {}) {
  const empty = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x20, 0x18, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d,
    0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x02, 0x00, 0x34, 0x25, 0xa4, 0x00,
    0x03, 0x70, 0x00, 0xfe, 0xfb, 0xfd, 0x50, 0x00,
  ]);
  const frame = new Image();
  await frame.load(empty);
  const base = new Image();
  await base.load(empty);
  base.convertToAnim();
  const out = await base.save(null, {
    width: 512,
    height: 512,
    frames: [
      { img: frame, delay: 100 },
      { img: frame, delay: 100 },
      { img: frame, delay: 100 },
    ],
    loops: 0,
  });
  if (withAlphaFlag) out[20] |= 0x10;
  return out;
}

test("alias .s dan .ss mengarah ke command yang benar", () => {
  const map = new Map();
  for (const command of [stiker, stikeraudio]) {
    map.set(command.name, command);
    for (const alias of command.aliases || []) map.set(alias, command);
  }
  assert.equal(map.get("s"), stiker);
  assert.equal(map.get("ss"), stikeraudio);
});

test("waveform audio 64 byte untuk pemutar mobile", () => {
  const pcm = Buffer.alloc(64 * 100 * 2);
  for (let i = 0; i < pcm.length / 2; i++) {
    pcm.writeInt16LE(i % 2 ? 0 : 16000, i * 2);
  }
  const waveform = stikeraudio.waveformFromPcm(pcm);
  assert.equal(waveform.length, 64);
  assert.equal(Math.max(...waveform), 100);
  assert.deepEqual(stikeraudio.waveformFromPcm(pcm.toString("binary")), waveform);
});

test("video tanpa audio terdeteksi dari stderr ffmpeg", () => {
  assert.equal(stikeraudio.isMissingAudioStream({ stderr: "Stream map '0:a:0' matches no streams." }), true);
  assert.equal(stikeraudio.isMissingAudioStream({ message: "Audio: does not contain any stream" }), true);
  assert.equal(stikeraudio.isMissingAudioStream({ message: "boom" }), false);

  const original = new Error("ffmpeg\nStream map '0:a:0' matches no streams.");
  assert.equal(stikeraudio.markNoAudio(original), original);
  assert.equal(original.soundStickerNoAudio, true);
  assert.match(original.message, /matches no streams/);
});

test("batas ukuran dan durasi stiker sesuai batas WhatsApp", () => {
  assert.ok(stiker.DEFAULT_MAX_VIDEO_SECONDS <= 10);
  assert.ok(stiker.DEFAULT_MAX_STICKER_BYTES <= 500_000);
  assert.ok(stiker.DEFAULT_MAX_STATIC_STICKER_BYTES <= 100_000);

  assert.ok(stikeraudio.MAX_DURATION_SECONDS <= 10);
  assert.ok(stikeraudio.MAX_AUDIO_BYTES <= 1_000_000);
  assert.ok(stikeraudio.MAX_STICKER_BYTES <= 500_000);
});

test("attachStickerExif menambahkan EXIF tanpa re-encode frame animasi", async () => {
  const animWebp = await makeAnimatedWebpBuffer({ withAlphaFlag: true });
  const tagged = await stiker.attachStickerExif(animWebp, {
    packName: "Pack Test",
    author: "Author Test",
  });

  assert.ok(tagged.length - animWebp.length < 512);
  assert.notEqual(tagged[20] & 0x10, 0);
  const loaded = new Image();
  await loaded.load(tagged);
  assert.equal(loaded.width, 512);
  assert.equal(loaded.height, 512);
  assert.equal(loaded.hasAnim, true);
  assert.equal(loaded.frames.length, 3);
  assert.ok(loaded.exif && loaded.exif.length > 22);
  const exifJson = JSON.parse(loaded.exif.subarray(22).toString("utf8"));
  assert.equal(exifJson["sticker-pack-name"], "Pack Test");
  assert.equal(exifJson["sticker-pack-publisher"], "Author Test");
});

test("encode biasa tidak berubah dan native sound sticker memakai audioStickerMessage (field 134)", async () => {
  soundSticker.install();
  const plain = proto.Message.create({ conversation: "halo" });
  assert.equal(proto.Message.decode(proto.Message.encode(plain).finish()).conversation, "halo");

  const animWebp = await makeAnimatedWebpBuffer();
  const oggAudio = makeOggOpus();
  const payload = soundSticker.buildSoundStickerPayload(animWebp, oggAudio);
  const quotedRaw = {
    key: { remoteJid: "6281111111111@s.whatsapp.net", id: "QUOTED123", fromMe: false },
    message: { conversation: "video asal" },
  };

  const fullMsg = await generateWAMessage(
    "6281111111111@s.whatsapp.net",
    payload,
    {
      userJid: "6280000000000@s.whatsapp.net",
      quoted: quotedRaw,
      upload: async (_path, opts) => ({
        mediaUrl: `https://mmg.whatsapp.net/d/f/${opts.mediaType}`,
        directPath: `/d/f/${opts.mediaType}`,
      }),
    },
  );

  const bytes = proto.Message.encode(fullMsg.message).finish();
  const top = fields(bytes);
  assert.ok(top.some((f) => f.field === 134));
  assert.ok(!top.some((f) => f.field === 26));

  const decoded = proto.Message.decode(bytes);
  assert.ok(decoded.audioStickerMessage);
  assert.ok(decoded.messageContextInfo?.messageSecret?.length === 32);

  const unwrapped = normalizeMessageContent(decoded);
  assert.equal(unwrapped.stickerMessage.isAnimated, true);
  assert.equal(unwrapped.stickerMessage.width, 512);
  assert.equal(unwrapped.stickerMessage.height, 512);
  assert.equal(unwrapped.stickerMessage.contextInfo.stanzaId, "QUOTED123");
  assert.equal(unwrapped.stickerMessage.audioMessage.mimetype, "audio/ogg; codecs=opus");
  assert.equal(unwrapped.stickerMessage.audioMessage.seconds, 3);
  assert.ok(unwrapped.stickerMessage.audioMessage.streamingSidecar?.length > 0);
  assert.equal(unwrapped.stickerMessage.audioMessage.ptt, null);

  const summary = soundSticker.inspectIncomingSoundSticker(bytes);
  assert.deepEqual(summary, {
    isAnimated: true,
    width: 512,
    height: 512,
    mimetype: "image/webp",
    audioMimetype: "audio/ogg; codecs=opus",
    audioSeconds: 3,
    hasStreamingSidecar: true,
  });
});

test("sendSoundSticker meneruskan quoted dan membersihkan opsi wrapper", async () => {
  const animWebp = await makeAnimatedWebpBuffer();
  const oggAudio = makeOggOpus();
  let captured = null;
  const fakeSock = {
    sendMessage: async (jid, content, opts) => {
      captured = { jid, content, opts };
      return { key: { remoteJid: jid, id: "MSG1", fromMe: true } };
    },
  };
  const quoted = { key: { id: "Q1" } };

  await soundSticker.sendSoundSticker(fakeSock, "62812@s.whatsapp.net", animWebp, oggAudio, {
    quoted,
    soundStickerAudio: "base64",
    soundStickerWaveform: "base64",
    soundStickerSeconds: 3,
    sendMediaAsSticker: true,
    stickerName: "Pack",
    stickerAuthor: "Auth",
  });

  assert.equal(captured.jid, "62812@s.whatsapp.net");
  assert.equal(captured.content.isAnimated, true);
  assert.equal(captured.content.width, 512);
  assert.equal(captured.content.height, 512);
  assert.equal(captured.content.sticker, animWebp);
  assert.equal(captured.content.sound, oggAudio);
  assert.deepEqual(captured.opts, { quoted });
});
