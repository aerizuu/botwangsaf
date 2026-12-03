const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { randomUUID } = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const {
  downloadMediaWithRetry,
  getQuotedMediaWithRetry,
  getErrorMessage,
  convertToWebp,
} = require("./stiker");
const { log } = require("../services/logger");

const execFileAsync = promisify(execFile);
const FFMPEG_PATH = process.env.FFMPEG_PATH || "ffmpeg";
const MAX_DURATION_SECONDS = Number(process.env.SOUND_STICKER_MAX_SECONDS) || 16;
const MAX_AUDIO_BYTES = Number(process.env.SOUND_STICKER_MAX_AUDIO_BYTES) || 5_000_000;
const MAX_STICKER_BYTES = Number(process.env.SOUND_STICKER_MAX_STICKER_BYTES) || 2_000_000;

function extensionOf(media) {
  return String(media?.mimetype || "")
    .toLowerCase()
    .split("/")[1]
    ?.split(";")[0] || "bin";
}

function waveformFromPcm(pcm) {
  if (!Buffer.isBuffer(pcm)) pcm = Buffer.from(pcm || "", "binary");
  const total = Math.floor(pcm.length / 2);
  if (!total) return Buffer.alloc(0);
  const count = 64;
  const block = Math.max(1, Math.floor(total / count));
  const values = [];
  for (let i = 0; i < count; i++) {
    let sum = 0;
    for (let j = 0; j < block; j++) {
      const index = i * block + j;
      sum += index < total ? Math.abs(pcm.readInt16LE(index * 2)) / 32768 : 0;
    }
    values.push(sum / block);
  }
  const max = Math.max(...values) || 1;
  return Buffer.from(values.map((value) => Math.max(0, Math.min(100, Math.floor((100 * value) / max)))));
}

function isMissingAudioStream(error) {
  return /matches no streams|does not contain any stream/i.test(String(error?.stderr || error?.message));
}

function markNoAudio(error) {
  if (isMissingAudioStream(error)) error.soundStickerNoAudio = true;
  return error;
}

async function toOpus(media) {
  const id = randomUUID();
  const inputPath = path.join(os.tmpdir(), `wa-ss-${id}.${extensionOf(media)}`);
  const outputPath = path.join(os.tmpdir(), `wa-ss-${id}.ogg`);

  try {
    await fs.writeFile(inputPath, Buffer.from(media.data, "base64"));
    // Mono 48kHz Ogg Opus for mobile WhatsApp compatibility, capped to MAX_DURATION_SECONDS.
    try {
      await execFileAsync(
        FFMPEG_PATH,
        [
          "-y",
          "-i",
          inputPath,
          "-t",
          String(MAX_DURATION_SECONDS),
          "-vn",
          "-sn",
          "-dn",
          "-map",
          "0:a:0",
          "-map_metadata",
          "-1",
          "-ac",
          "1",
          "-ar",
          "48000",
          "-c:a",
          "libopus",
          "-b:a",
          "64k",
          "-vbr",
          "on",
          "-application",
          "audio",
          "-avoid_negative_ts",
          "make_zero",
          "-f",
          "ogg",
          outputPath,
        ],
        { maxBuffer: 16 * 1024 * 1024 },
      );
    } catch (error) {
      throw markNoAudio(error);
    }
    const buffer = await fs.readFile(outputPath);
    if (buffer.length > MAX_AUDIO_BYTES) throw new Error("audio sticker terlalu besar");
    const { stdout } = await execFileAsync(
      FFMPEG_PATH,
      ["-v", "error", "-i", outputPath, "-f", "s16le", "-ac", "1", "-ar", "8000", "pipe:1"],
      { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 },
    );
    const pcm = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || "", "binary");
    return {
      data: buffer.toString("base64"),
      waveform: waveformFromPcm(pcm).toString("base64"),
      seconds: Math.max(1, Math.round(pcm.length / 2 / 8000)),
    };
  } finally {
    await Promise.allSettled([fs.unlink(inputPath), fs.unlink(outputPath)]);
  }
}

async function findVideoSource(message, state) {
  if (message.hasMedia) return message;
  if (message.hasQuotedMsg) {
    try {
      const quoted = await getQuotedMediaWithRetry(message);
      if (quoted?.hasMedia) return quoted;
    } catch (error) {
      log("WARN", "Reply .ss tidak bisa dibaca", getErrorMessage(error));
    }
  }
  return state.lastMedia?.get(message.from) || null;
}

module.exports = {
  MAX_DURATION_SECONDS,
  MAX_AUDIO_BYTES,
  MAX_STICKER_BYTES,
  waveformFromPcm,
  isMissingAudioStream,
  markNoAudio,
  name: "stikeraudio",
  aliases: ["ss"],
  description: "Membuat stiker bergerak bersuara dari video MP4 yang dikirim atau direply.",
  usage: "ss",
  async execute({ message, state }) {
    const source = await findVideoSource(message, state);
    if (!source) {
      await message.reply("Kirim video MP4 dengan caption `.ss`, reply video dengan `.ss`, atau kirim `.ss` setelah video.");
      return;
    }

    let media;
    try {
      media = await downloadMediaWithRetry(source);
    } catch (error) {
      log("WARN", "Video .ss gagal diunduh", getErrorMessage(error));
      await message.reply("Video gagal diunduh. Coba kirim ulang lalu ketik `.ss`.");
      return;
    }

    if (!media || !String(media.mimetype || "").toLowerCase().startsWith("video/")) {
      await message.reply("`.ss` butuh video MP4 bersuara. Untuk gambar/video biasa pakai `.s`.");
      return;
    }

    try {
      const [sticker, audio] = await Promise.all([
        convertToWebp(media, {
          maxSeconds: MAX_DURATION_SECONDS,
          maxBytes: MAX_STICKER_BYTES,
        }),
        toOpus(media),
      ]);
      await message.reply(
        { mimetype: "image/webp", data: sticker.data, filename: "sound-sticker.webp" },
        undefined,
        {
          sendMediaAsSticker: true,
          soundStickerAudio: audio.data,
          soundStickerWaveform: audio.waveform,
          soundStickerSeconds: audio.seconds,
          stickerName: state.config.stickerPackname,
          stickerAuthor: state.config.stickerAuthor,
        },
      );
    } catch (error) {
      const detail = getErrorMessage(error);
      log("ERROR", "Pembuatan stiker bersuara gagal", detail);
      await message.reply(
        error?.soundStickerNoAudio
          ? "Video itu tidak punya audio. Kirim MP4 yang ada suaranya lalu `.ss`."
          : "Gagal membuat stiker bersuara. Coba video MP4 lain.",
      );
    }
  },
};
