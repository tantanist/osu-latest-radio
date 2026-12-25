// osz (zip) から、再生に必要な音源・背景画像・背景動画・kiai区間を取り出す。外部ライブラリ不要。
(() => {
  'use strict';

  const MAX_ENTRY_BYTES = 50 * 1024 * 1024; // 展開後サイズの上限
  const MAX_LINE_LENGTH = 1_000; // 異常に長い行は読まない（細工された譜面で解析が終わらなくなるのを防ぐ）
  const normalize = (path) => path.trim().replace(/\\/g, '/').toLowerCase();

  function decodeName(bytes, isUtf8) {
    if (isUtf8) return new TextDecoder().decode(bytes);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return new TextDecoder('shift_jis').decode(bytes);
    }
  }

  // zipの中央ディレクトリを読み、正規化したパス → エントリ情報 のMapを返す
  function readDirectory(buffer) {
    const view = new DataView(buffer);
    let eocd = buffer.byteLength - 22;
    while (eocd >= 0 && view.getUint32(eocd, true) !== 0x06054b50) eocd--;
    if (eocd < 0) throw new Error('Not a valid zip archive');

    const count = view.getUint16(eocd + 10, true);
    let pos = view.getUint32(eocd + 16, true);
    const entries = new Map();
    for (let i = 0; i < count; i++) {
      if (view.getUint32(pos, true) !== 0x02014b50) throw new Error('Corrupted zip directory');
      const flags = view.getUint16(pos + 8, true);
      const nameLength = view.getUint16(pos + 28, true);
      const name = decodeName(new Uint8Array(buffer, pos + 46, nameLength), (flags & 0x800) !== 0);
      entries.set(normalize(name), {
        encrypted: (flags & 1) !== 0,
        method: view.getUint16(pos + 10, true),
        packedSize: view.getUint32(pos + 20, true),
        size: view.getUint32(pos + 24, true),
        offset: view.getUint32(pos + 42, true),
      });
      pos += 46 + nameLength + view.getUint16(pos + 30, true) + view.getUint16(pos + 32, true);
    }
    return entries;
  }

  async function readEntry(buffer, entry) {
    if (entry.encrypted) throw new Error('Encrypted archives are not supported');
    if (entry.size > MAX_ENTRY_BYTES) throw new Error('File is too large');
    const view = new DataView(buffer);
    const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
    const packed = new Uint8Array(buffer, start, entry.packedSize);
    if (entry.method === 0) return packed.slice().buffer;
    if (entry.method !== 8) throw new Error(`Unsupported compression method (${entry.method})`);

    const reader = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_ENTRY_BYTES) {
        await reader.cancel();
        throw new Error('File is too large');
      }
      chunks.push(value);
    }
    return new Blob(chunks).arrayBuffer();
  }

  function parseOsu(text) {
    const info = { audio: null, background: null, video: null, kiai: [] };
    let section = '';
    let kiaiStart = null;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.length > MAX_LINE_LENGTH || line.startsWith('//')) continue;
      if (line.startsWith('[')) {
        section = line;
      } else if (section === '[General]' && line.startsWith('AudioFilename')) {
        info.audio = line.slice(line.indexOf(':') + 1).trim();
      } else if (section === '[Events]') {
        const [, type, offset, file] = line.match(/^(0|1|Background|Video)\s*,\s*(-?\d+)[^,]*,\s*"?([^",]+)"?/i) ?? [];
        if (/^(0|background)$/i.test(type)) info.background ??= file;
        // offset は動画が始まる時刻 (ms)。負なら曲より先に始まっている
        if (/^(1|video)$/i.test(type)) info.video ??= { file, offset: Number(offset) / 1000 };
      } else if (section === '[TimingPoints]') {
        const cols = line.split(',');
        const time = Number(cols[0]) / 1000;
        const isKiai = (Number(cols[7]) & 1) === 1;
        if (isKiai && kiaiStart === null) kiaiStart = time;
        if (!isKiai && kiaiStart !== null) {
          info.kiai.push({ start: kiaiStart, end: time });
          kiaiStart = null;
        }
      }
    }
    if (kiaiStart !== null) info.kiai.push({ start: kiaiStart, end: Infinity });
    return info;
  }

  // 拡張子は当てにならないことがあるため、先頭バイトで判定する
  function sniffType(buffer) {
    const b = new Uint8Array(buffer, 0, Math.min(12, buffer.byteLength));
    const ascii = String.fromCharCode(...b);
    if (ascii.startsWith('OggS')) return 'audio/ogg';
    if (ascii.startsWith('RIFF')) return { WAVE: 'audio/wav', WEBP: 'image/webp', 'AVI ': 'video/x-msvideo' }[ascii.slice(8)] ?? '';
    if (ascii.startsWith('FLV')) return 'video/x-flv';
    if (ascii.startsWith('\x1a\x45\xdf\xa3')) return 'video/webm';
    if (ascii.slice(4, 8) === 'ftyp') return 'video/mp4';
    if (ascii.startsWith('ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
    if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
    if (ascii.startsWith('\x89PNG')) return 'image/png';
    return '';
  }

  async function toBlob(buffer, entry) {
    const data = await readEntry(buffer, entry);
    return new Blob([data], { type: sniffType(data) });
  }

  // 画像と動画はなくても再生できるので、読めなければ null にする
  async function readMedia(buffer, entry, kind) {
    const blob = entry ? await toBlob(buffer, entry).catch(() => null) : null;
    return blob?.type.startsWith(`${kind}/`) ? blob : null;
  }

  async function extractTrack(buffer, { withVideo = false } = {}) {
    const entries = readDirectory(buffer);
    let info = null;
    for (const [name, entry] of entries) {
      if (!name.endsWith('.osu')) continue;
      const parsed = parseOsu(new TextDecoder().decode(await readEntry(buffer, entry)));
      if (!parsed.audio) continue;
      // 難易度によって背景や動画の指定が抜けていることがあるので、他の難易度から補う
      info ??= parsed;
      if (parsed.audio === info.audio) {
        info.background ??= parsed.background;
        info.video ??= parsed.video;
      }
      if (info.background && (info.video || !withVideo)) break;
    }
    if (!info) throw new Error('No audio file is specified');
    // 動画がストーリーボード (.osb) 側で指定されている譜面もある
    for (const [name, entry] of withVideo && !info.video ? entries : []) {
      if (!name.endsWith('.osb')) continue;
      info.video = parseOsu(new TextDecoder().decode(await readEntry(buffer, entry))).video;
      break;
    }

    // 文字コードの違いで名前が一致しない場合は、最大の音声ファイルを曲とみなす
    const audioEntry = entries.get(normalize(info.audio))
      ?? [...entries].filter(([name]) => /\.(mp3|ogg|wav)$/.test(name)).sort((a, b) => b[1].size - a[1].size)[0]?.[1];
    if (!audioEntry) throw new Error('The audio file is missing');

    const video = withVideo && info.video ? await readMedia(buffer, entries.get(normalize(info.video.file)), 'video') : null;
    return {
      audio: await toBlob(buffer, audioEntry),
      cover: info.background ? await readMedia(buffer, entries.get(normalize(info.background)), 'image') : null,
      video: video && { blob: video, offset: info.video.offset },
      kiai: info.kiai,
    };
  }

  window.Osz = { extractTrack };
})();
