const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { Image } = require("node-webpmux");
const { log } = require("../services/logger");

const execFileAsync = promisify(execFile);
const FFMPEG_PATH = process.env.FFMPEG_PATH || "ffmpeg";
const DEFAULT_MAX_VIDEO_SECONDS = Number(process.env.STICKER_MAX_SECONDS) || 10;
const DEFAULT_MAX_STICKER_BYTES = Number(process.env.STICKER_MAX_BYTES) || 500_000;
const DEFAULT_MAX_STATIC_STICKER_BYTES = Number(process.env.STATIC_STICKER_MAX_BYTES) || 100_000;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function requestMediaDownload(message) {
  // This is only an optimization for older WhatsApp Web versions. The
  // internal WAWebCollections API changes frequently, especially locally.
  // Never let it prevent whatsapp-web.js' public downloadMedia() from running.
  if (!message.client?.pupPage || !message.id?._serialized) return false;

  try {
    return await message.client.pupPage.evaluate(async (messageId) => {
      const collections = window.require?.("WAWebCollections");
      const collection = collections?.Msg;
      if (!collection) return false;

      const message =
        collection.get(messageId) ||
        (await collection.getMessagesById?.([messageId]))?.messages?.[0];
      if (!message?.mediaData || message.mediaData.mediaStage === "REUPLOADING") {
        return false;
      }
      if (message.mediaData.mediaStage !== "RESOLVED") {
        await message.downloadMedia?.({
          downloadEvenIfExpensive: true,
          rmrReason: 1,
        });
      }
      return message.mediaData.mediaStage === "RESOLVED";
    }, message.id._serialized);
  } catch {
    return false;
  }
}

async function downloadMediaWithRetry(message) {
  let lastError;

  // New incoming media can still be in WhatsApp's FETCHING state when the
  // message event arrives. Wait for WhatsApp Web to resolve it before asking
  // whatsapp-web.js to decrypt and return the file.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      // Give WhatsApp Web a moment to finish fetching the encrypted media.
      await requestMediaDownload(message);
      const media = await message.downloadMedia();
      if (media?.data) return media;
    } catch (error) {
      lastError = error;
    }

    if (attempt < 5) {
      await delay(1500);
    }
  }

  if (lastError) {
    const detail = lastError?.message || String(lastError);
    throw new Error(`WhatsApp tidak mengembalikan media setelah 6 percobaan: ${detail}`);
  }
  return null;
}

function getErrorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    if (error.message) return String(error.message);
    if (error.name) return String(error.name);
  }
  try {
    return JSON.stringify(error);
  } catch {
    return "unknown error";
  }
}

async function getQuotedMediaWithRetry(message) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const quoted = await message.getQuotedMessage();
      if (quoted?.hasMedia) return quoted;
    } catch (error) {
      lastError = error;
    }
    if (attempt < 2) await delay(1000);
  }
  if (lastError) {
    throw new Error(`pesan reply tidak bisa dibaca (${getErrorMessage(lastError)})`);
  }
  return null;
}

function buildStickerExif({ packName, author, categories = ["✨"] } = {}) {
  const pack = packName || process.env.STICKER_PACKNAME || "Made with ❤️ by DrxDvs";
  const publisher = author || process.env.STICKER_AUTHOR || "ENGINE V6 | DrxDvs";
  const packId = createHash("sha256")
    .update(`${pack}\0${publisher}`)
    .digest("hex")
    .slice(0, 32);
  const json = Buffer.from(
    JSON.stringify({
      "sticker-pack-id": packId,
      "sticker-pack-name": pack,
      "sticker-pack-publisher": publisher,
      emojis: categories,
    }),
    "utf8",
  );
  const exif = Buffer.concat([
    Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
    ]),
    json,
  ]);
  exif.writeUIntLE(json.length, 14, 4);
  return exif;
}

async function attachStickerExif(webpBuffer, metadata = {}) {
  const img = new Image();
  await img.load(webpBuffer);
  img.exif = buildStickerExif(metadata);
  const out = await img.save(null);
  const hadVp8xAlpha =
    webpBuffer.length >= 21 &&
    webpBuffer.toString("latin1", 12, 16) === "VP8X" &&
    (webpBuffer[20] & 0x10) !== 0;
  if (
    hadVp8xAlpha &&
    out.length >= 21 &&
    out.toString("latin1", 12, 16) === "VP8X"
  ) {
    out[20] |= 0x10;
  }
  return out;
}

async function convertToWebp(media, options = {}) {
  const mimeType = String(media.mimetype || "").toLowerCase();
  const isAnimatedInput = mimeType.startsWith("video/") || mimeType === "image/gif";
  const extension = mimeType.split(";")[0].split("/")[1] || "bin";
  const maxSeconds = Number(options.maxSeconds) || DEFAULT_MAX_VIDEO_SECONDS;
  const maxBytes = Number(options.maxBytes) || (
    isAnimatedInput ? DEFAULT_MAX_STICKER_BYTES : DEFAULT_MAX_STATIC_STICKER_BYTES
  );
  const id = randomUUID();
  const inputPath = path.join(os.tmpdir(), `wa-sticker-${id}.${extension}`);
  const outputPath = path.join(os.tmpdir(), `wa-sticker-${id}.webp`);

  const encodeWebp = async ({ fps, quality, size, seconds }) => {
    const squareFilter =
      `scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p`;
    const videoFilter = isAnimatedInput ? `fps=${fps},${squareFilter}` : squareFilter;

    await execFileAsync(
      FFMPEG_PATH,
      [
        "-y",
        "-i",
        inputPath,
        "-vf",
        videoFilter,
        "-vcodec",
        "libwebp",
        "-lossless",
        "0",
        "-compression_level",
        "6",
        "-q:v",
        String(quality),
        ...(isAnimatedInput ? ["-t", String(seconds), "-loop", "0", "-an"] : ["-frames:v", "1", "-loop", "0"]),
        outputPath,
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    return fs.readFile(outputPath);
  };

  const presets = isAnimatedInput
    ? [
        { fps: 12, quality: 70, size: 512, seconds: maxSeconds },
        { fps: 10, quality: 55, size: 512, seconds: maxSeconds },
        { fps: 8, quality: 45, size: 416, seconds: maxSeconds },
        { fps: 8, quality: 35, size: 320, seconds: maxSeconds },
        { fps: 6, quality: 28, size: 256, seconds: maxSeconds },
        { fps: 6, quality: 24, size: 256, seconds: Math.min(maxSeconds, 6) },
        { fps: 5, quality: 20, size: 224, seconds: Math.min(maxSeconds, 4) },
      ]
    : [
        { quality: 80, size: 512 },
        { quality: 65, size: 512 },
        { quality: 45, size: 512 },
        { quality: 30, size: 384 },
        { quality: 20, size: 320 },
      ];

  const exifMetadata = {
    packName: options.packName || process.env.STICKER_PACKNAME || "Made with ❤️ by DrxDvs",
    author: options.author || process.env.STICKER_AUTHOR || "ENGINE V6 | DrxDvs",
  };

  try {
    await fs.writeFile(inputPath, Buffer.from(media.data, "base64"));
    // Keep the complete original image inside a 512x512 transparent canvas and
    // write WhatsApp EXIF directly with node-webpmux without re-encoding frames.
    let bestBuffer = null;
    let bestSeconds = maxSeconds;
    for (const preset of presets) {
      const stickerBuffer = await encodeWebp(preset);
      const finalBuffer = await attachStickerExif(stickerBuffer, exifMetadata);
      if (!bestBuffer || finalBuffer.length < bestBuffer.length) {
        bestBuffer = finalBuffer;
        bestSeconds = preset.seconds || maxSeconds;
      }
      if (finalBuffer.length <= maxBytes) {
        return {
          mimetype: "image/webp",
          data: finalBuffer.toString("base64"),
          filename: "sticker.webp",
          seconds: preset.seconds,
        };
      }
    }

    const error = new Error(
      `Ukuran stiker (${bestBuffer?.length || 0} bytes) melebihi batas WhatsApp (${maxBytes} bytes)`,
    );
    error.stickerTooLarge = true;
    error.stickerBytes = bestBuffer?.length || 0;
    error.maxBytes = maxBytes;
    error.seconds = bestSeconds;
    throw error;
  } finally {
    await Promise.allSettled([fs.unlink(inputPath), fs.unlink(outputPath)]);
  }
}

module.exports = {
  DEFAULT_MAX_VIDEO_SECONDS,
  DEFAULT_MAX_STICKER_BYTES,
  DEFAULT_MAX_STATIC_STICKER_BYTES,
  buildStickerExif,
  attachStickerExif,
  name: "stiker",
  aliases: ["sticker", "s"],
  description: "Membuat stiker dari gambar/video pendek yang dikirim atau direply.",
  usage: "stiker / s",
  // Dipakai ulang oleh command stikeraudio (.ss).
  downloadMediaWithRetry,
  getQuotedMediaWithRetry,
  getErrorMessage,
  convertToWebp,
  async execute({ message, state }) {
    let sourceMessage = message;

    if (!message.hasMedia) {
      sourceMessage = null;

      if (message.hasQuotedMsg) {
        try {
          sourceMessage = await getQuotedMediaWithRetry(message);
        } catch (error) {
          log("WARN", "Media reply stiker tidak tersedia", getErrorMessage(error));
        }
      }
    }

    if (!sourceMessage?.hasMedia) {
      await message.reply("Kirim gambar/video dengan caption `.s`, reply media dengan `.s`, atau kirim `.s` setelah media.");
      return;
    }

    let media;
    try {
      media = await downloadMediaWithRetry(sourceMessage);
    } catch (error) {
      log("WARN", "Media stiker gagal diunduh", getErrorMessage(error));
      await message.reply("Media gagal diunduh. Coba kirim ulang gambar/video lalu ketik `.s`.");
      return;
    }

    if (!media) {
      await message.reply("Media gagal dibaca. Coba kirim ulang lalu ketik `.s`.");
      return;
    }

    const mimeType = String(media.mimetype || "").toLowerCase();
    const isImage = mimeType.startsWith("image/");
    const isVideo = mimeType.startsWith("video/");

    if (!isImage && !isVideo) {
      await message.reply("Media harus gambar/video. Untuk audio pakai `.ss`.");
      return;
    }

    try {
      const stickerMedia = await convertToWebp(media, {
        packName: state.config.stickerPackname,
        author: state.config.stickerAuthor,
      });
      await message.reply(stickerMedia, undefined, {
        sendMediaAsSticker: true,
        stickerName: state.config.stickerPackname,
        stickerAuthor: state.config.stickerAuthor,
      });
    } catch (error) {
      log("ERROR", "Pembuatan stiker gagal", getErrorMessage(error));
      if (error?.stickerTooLarge) {
        await message.reply("Ukuran stiker melebihi batas WhatsApp (maks. 500 KB animasi / 100 KB gambar). Gunakan media yang lebih pendek atau lebih ringan.");
        return;
      }
      await message.reply(
        isVideo
          ? "Video tidak bisa dijadikan stiker. Gunakan video pendek (maks. 10 detik) atau gambar, lalu ketik `.s`."
          : "Gagal membuat stiker dari gambar ini. Coba kirim gambar lain lalu ketik `.s`."
      );
    }
  },
};
