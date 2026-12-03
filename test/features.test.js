const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { proto } = require("@whiskeysockets/baileys");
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

test("stiker bersuara membungkus audio di field 134 -> 1 -> 26 dengan MediaDomainInfo.e2EeMediaKey", () => {
  const mediaKey = Buffer.alloc(32, 7);
  const sticker = proto.Message.StickerMessage.create({ url: "webp", isAnimated: true });
  const audio = proto.Message.AudioMessage.create({
    url: "opus",
    mimetype: "audio/ogg; codecs=opus",
    mediaKey,
  });
  const bytes = soundSticker.soundStickerField(sticker, audio);

  const wrapper = fields(bytes);
  assert.equal(wrapper.length, 1);
  assert.equal(wrapper[0].field, 134);

  const inner = fields(fields(wrapper[0].value)[0].value);
  const wrappedSticker = inner.find((f) => f.field === 26);
  assert.ok(wrappedSticker);

  const stickerFields = fields(wrappedSticker.value);
  assert.ok(stickerFields.some((f) => f.field === 24 && f.value === 0));
  assert.ok(!stickerFields.some((f) => f.field === 17));
  const audioField = stickerFields.find((f) => f.field === 26);
  assert.ok(audioField);

  const audioFields = fields(audioField.value);
  assert.ok(!audioFields.some((f) => f.field === 6));
  const context = audioFields.find((f) => f.field === 17);
  assert.ok(context);
  const mediaDomain = fields(context.value).find((f) => f.field === 74);
  assert.ok(mediaDomain);
  const domainFields = fields(mediaDomain.value);
  assert.ok(domainFields.some((f) => f.field === 1 && f.value === 1));
  const e2eeKey = domainFields.find((f) => f.field === 2);
  assert.ok(e2eeKey);
  assert.deepEqual(e2eeKey.value, mediaKey);
});

test("encode biasa tidak berubah setelah patch dipasang", () => {
  soundSticker.install();
  const message = proto.Message.create({ conversation: "halo" });
  assert.equal(proto.Message.decode(proto.Message.encode(message).finish()).conversation, "halo");
});

test("encode patch memindahkan stiker bersuara ke field 134", () => {
  soundSticker.install();
  const message = proto.Message.create({ stickerMessage: { url: "webp" } });
  message[soundSticker.SOUND_STICKER_AUDIO] = proto.Message.AudioMessage.create({
    url: "opus",
    mimetype: "audio/ogg; codecs=opus",
  });

  const bytes = proto.Message.encode(message).finish();
  const top = fields(bytes);
  assert.ok(top.some((f) => f.field === 134));
  assert.ok(!top.some((f) => f.field === 26));
  assert.ok(!proto.Message.decode(bytes).stickerMessage);
});

test("encode patch aman dengan writer dan menempel di deviceSentMessage tanpa double-wrap", () => {
  soundSticker.install();
  const { Writer } = require("protobufjs/minimal");
  const message = proto.Message.create({ stickerMessage: { url: "webp", isAnimated: true } });
  const audio = proto.Message.AudioMessage.create({
    url: "opus",
    mimetype: "audio/ogg; codecs=opus",
    ptt: true,
  });
  message[soundSticker.SOUND_STICKER_AUDIO] = audio;

  const noWriterBytes = proto.Message.encode(message).finish();
  const writer = Writer.create();
  proto.Message.encode(message, writer);
  const withWriterBytes = writer.finish();
  assert.deepEqual(withWriterBytes, noWriterBytes);

  const direct = fields(withWriterBytes);
  const direct134 = direct.find((f) => f.field === 134);
  assert.ok(direct134);
  assert.ok(!direct.some((f) => f.field === 26));
  const directInner = fields(direct134.value);
  assert.equal(directInner[0].field, 1);
  assert.equal(fields(directInner[0].value)[0].field, 26);

  const outer = proto.Message.create({
    deviceSentMessage: { destinationJid: "1@s.whatsapp.net", message },
  });
  const nestedMessage = fields(
    fields(proto.Message.encode(outer).finish()).find((f) => f.field === 31).value,
  ).find((f) => f.field === 2);
  const nested134 = fields(nestedMessage.value).find((f) => f.field === 134);
  assert.ok(nested134);
  const nestedInner = fields(nested134.value);
  assert.equal(nestedInner[0].field, 1);
  const nestedSticker = fields(nestedInner[0].value).find((f) => f.field === 26);
  assert.ok(nestedSticker);
  assert.ok(fields(nestedSticker.value).some((f) => f.field === 26));
});

test("batas durasi dan ukuran maksimal .ss sudah diperbesar", () => {
  assert.ok(stikeraudio.MAX_DURATION_SECONDS >= 16);
  assert.ok(stikeraudio.MAX_AUDIO_BYTES >= 5_000_000);
  assert.ok(stikeraudio.MAX_STICKER_BYTES >= 2_000_000);
});

test("inspector menangkap struktur raw protobuf sound sticker masuk", () => {
  soundSticker.install();
  const message = proto.Message.create({
    stickerMessage: { url: "https://example.com/s", mimetype: "image/webp", isAnimated: true },
  });
  message[soundSticker.SOUND_STICKER_AUDIO] = proto.Message.AudioMessage.create({
    url: "https://example.com/a",
    mimetype: "audio/ogg; codecs=opus",
    ptt: true,
    seconds: 5,
  });
  const encoded = proto.Message.encode(message).finish();
  const summary = soundSticker.inspectIncomingSoundSticker(encoded);
  assert.ok(summary);
  assert.ok(summary.topFields.includes(134));
  assert.ok(Array.isArray(summary.f134));
});
