import { GoogleGenAI, Type, createPartFromUri, createUserContent } from '@google/genai';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const exec = promisify(execFile);
const model = 'gemini-4-hydrogen';
const ttsModel = 'gemini-3.8-flash-tts';
const names = { hi: 'Hindi', es: 'Spanish', fr: 'French', de: 'German', ja: 'Japanese' };
// Increment this when the spoken-text recipe changes, so stale clips are never reused.
const audioRevision = 'v2';
// Change this independently to remix existing voice clips without new Gemini calls.
const mixRevision = 'm2';

async function exists(file) {
  try { return (await stat(file)).size > 0; } catch { return false; }
}

async function command(binary, args) {
  try {
    return await exec(binary, args, { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    throw new Error(`${binary} failed: ${error.stderr?.trim() || error.message}`);
  }
}

async function probe(file) {
  const { stdout } = await command('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file]);
  const duration = Number(JSON.parse(stdout).format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Could not read duration of ${path.basename(file)}`);
  return duration;
}

async function measureLoudness(file) {
  const { stderr } = await command('ffmpeg', [
    '-hide_banner', '-nostats', '-i', file, '-vn',
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'
  ]);
  const report = stderr.match(/\{\s*"input_i"[\s\S]*?\}/)?.[0];
  if (!report) throw new Error(`Could not measure loudness of ${path.basename(file)}`);
  const lufs = Number(JSON.parse(report).input_i);
  if (!Number.isFinite(lufs)) throw new Error(`Invalid loudness of ${path.basename(file)}`);
  return lufs;
}

function timestamp(seconds) {
  const ms = Math.round(seconds * 1000);
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  const secs = Math.floor(ms / 1000) % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

function vtt(segments, code) {
  return `WEBVTT\n\n${segments.map((s, i) => `${i + 1}\n${timestamp(s.start_sec)} --> ${timestamp(s.end_sec)}\n${(code === 'en' ? s.english_text : s.translations[code]).replaceAll('-->', '→')}\n`).join('\n')}`;
}

function wavFromPcm(pcm, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(pcm.length + 36, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function mapLimit(items, limit, fn) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await fn(items[index], index);
    }
  }));
}

function atempoFilters(ratio) {
  const filters = [];
  while (ratio > 1.35) { filters.push('atempo=1.35'); ratio /= 1.35; }
  if (ratio > 1.001) filters.push(`atempo=${ratio.toFixed(6)}`);
  return filters;
}

async function generateTrack(ai, code, segments, duration, outputDir, onProgress) {
  const audioFile = path.join(outputDir, `audio_${code}_${audioRevision}.m4a`);
  if (await exists(audioFile)) {
    for (const _segment of segments) await onProgress();
    return;
  }
  const clipDir = path.join(outputDir, `clips_${code}_${audioRevision}`);
  await mkdir(clipDir, { recursive: true });
  const aligned = new Array(segments.length);
  await mapLimit(segments, 3, async (segment, i) => {
    const raw = path.join(clipDir, `${String(i).padStart(4, '0')}.wav`);
    const target = path.join(clipDir, `${String(i).padStart(4, '0')}_aligned.wav`);
    if (!(await exists(target))) {
      if (!(await exists(raw))) {
        const response = await ai.models.generateContent({
          model: ttsModel,
          // Send only the words to speak. Instructions in this field can be read aloud.
          contents: segment.translations[code],
          config: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } } }
        });
        const audio = response.candidates?.[0]?.content?.parts?.find(part => part.inlineData?.data)?.inlineData;
        if (!audio) throw new Error(`Gemini TTS returned no audio for ${code} segment ${i + 1}`);
        const bytes = Buffer.from(audio.data, 'base64');
        const rate = Number(audio.mimeType?.match(/rate=(\d+)/)?.[1] || 24000);
        // Gemini can return either a complete WAV or headerless PCM, depending on API version.
        const isWav = bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WAVE';
        await writeFile(raw, isWav ? bytes : wavFromPcm(bytes, rate));
      }
      const actual = await probe(raw);
      const slot = segment.end_sec - segment.start_sec;
      const filters = [...atempoFilters(actual / slot), `apad`, `atrim=duration=${slot.toFixed(3)}`, 'asetpts=PTS-STARTPTS'];
      await command('ffmpeg', ['-y', '-v', 'error', '-i', raw, '-af', filters.join(','), '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', target]);
    }
    aligned[i] = target;
    await onProgress();
  });

  // Build a continuous track with every clip offset from the video time origin.
  const filter = aligned.map((_file, i) => `[${i + 1}:a]adelay=${Math.round(segments[i].start_sec * 1000)}:all=1[a${i}]`).join(';') +
    `;[0:a]${aligned.map((_file, i) => `[a${i}]`).join('')}amix=inputs=${aligned.length + 1}:duration=first:dropout_transition=0,atrim=duration=${duration.toFixed(3)}[out]`;
  // Pass the graph directly: older Windows FFmpeg builds omit -filter_complex_script.
  await command('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `anullsrc=r=48000:cl=mono`, ...aligned.flatMap(file => ['-i', file]), '-filter_complex', filter, '-map', '[out]', '-t', String(duration), '-c:a', 'aac', '-b:a', '128k', audioFile]);
}

async function separateBackground(uploadPath, outputDir, duration, update) {
  const bed = path.join(outputDir, 'background_no_vocals.wav');
  if (await exists(bed)) return bed;
  const source = path.join(outputDir, 'source_audio.wav');
  if (!(await exists(source))) {
    await command('ffmpeg', ['-y', '-v', 'error', '-i', uploadPath, '-map', '0:a:0', '-vn', '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', source]);
  }
  await update({ status: 'transcribing', progress: 11, message: 'Separating dialogue from music and effects' });
  const stemsRoot = path.join(outputDir, 'stems');
  const python = process.env.DEMUCS_PYTHON || 'python';
  try {
    await command(python, ['-m', 'demucs', '-n', 'htdemucs', '--two-stems', 'vocals', '-o', stemsRoot, source]);
  } catch (error) {
    throw new Error(`Music separation failed. Install Demucs with Python 3.10–3.12 and set DEMUCS_PYTHON in backend/.env. ${error.message}`);
  }
  const generated = path.join(stemsRoot, 'htdemucs', 'source_audio', 'no_vocals.wav');
  if (!(await exists(generated))) throw new Error('Demucs did not create the no_vocals.wav background stem.');
  await command('ffmpeg', ['-y', '-v', 'error', '-i', generated, '-af', `apad,atrim=duration=${duration.toFixed(3)}`, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', bed]);
  return bed;
}

async function mixBackground(outputDir, codes, duration, bed) {
  const originalVoice = path.join(outputDir, 'stems', 'htdemucs', 'source_audio', 'vocals.wav');
  if (!(await exists(originalVoice))) throw new Error('The original dialogue stem is missing.');
  // Match the source dialogue rather than using a fixed gain that varies by recording.
  const sourceVoiceLufs = await measureLoudness(originalVoice);
  const targetLufs = Math.max(-21, Math.min(-14, sourceVoiceLufs));
  const report = { sourceVoiceLufs, targetVoiceLufs: targetLufs, tracks: {} };
  for (const code of codes) {
    const voice = path.join(outputDir, `audio_${code}_${audioRevision}.m4a`);
    const mixed = path.join(outputDir, `mix_${code}_${audioRevision}_${mixRevision}.m4a`);
    report.tracks[code] = { rawVoiceLufs: await measureLoudness(voice) };
    if (!(await exists(mixed))) {
      // Normalize speech first. The source bed keeps its original level and is ducked only under speech.
      const filter = `[1:a]highpass=f=80,loudnorm=I=${targetLufs.toFixed(2)}:TP=-2:LRA=7,asplit=2[voice][key];[0:a][key]sidechaincompress=threshold=0.08:ratio=3:attack=15:release=300[bed];[bed][voice]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95:attack=5:release=50,atrim=duration=${duration.toFixed(3)}[out]`;
      await command('ffmpeg', ['-y', '-v', 'error', '-i', bed, '-i', voice, '-filter_complex', filter, '-map', '[out]', '-t', String(duration), '-c:a', 'aac', '-b:a', '192k', mixed]);
    }
    report.tracks[code].mixedLufs = await measureLoudness(mixed);
  }
  await writeFile(path.join(outputDir, `mix_report_${mixRevision}.json`), JSON.stringify(report, null, 2));
}

async function packageHls(uploadPath, outputDir, codes) {
  for (const name of ['video', 'en', ...codes]) await mkdir(path.join(outputDir, `rendition_${name}`), { recursive: true });
  const inputs = codes.flatMap(code => ['-i', path.join(outputDir, `mix_${code}_${audioRevision}_${mixRevision}.m4a`)]);
  const mapping = ['-map', '0:v:0', '-map', '0:a:0', ...codes.flatMap((_code, i) => ['-map', `${i + 1}:a:0`])];
  const variants = ['v:0,agroup:audio,name:video', 'a:0,agroup:audio,name:en,default:yes,language:en', ...codes.map((code, i) => `a:${i + 1},agroup:audio,name:${code},default:no,language:${code}`)].join(' ');
  await command('ffmpeg', [
    '-y', '-v', 'error', '-i', uploadPath, ...inputs, ...mapping,
    '-c:v', 'libx264', '-preset', 'veryfast', '-r', '30', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000',
    '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
    '-hls_segment_type', 'mpegts', '-master_pl_name', 'master.m3u8', '-var_stream_map', variants,
    '-hls_segment_filename', path.join(outputDir, 'rendition_%v', 'segment_%04d.ts'),
    path.join(outputDir, 'rendition_%v', 'index.m3u8')
  ]);
  // Windows FFmpeg may write backslashes into playlist URIs; HLS requires URL paths.
  const master = path.join(outputDir, 'master.m3u8');
  await writeFile(master, (await readFile(master, 'utf8')).replaceAll('\\', '/'));
}

export async function runPipeline({ job, uploadPath, outputDir, update }) {
  if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === 'replace_with_your_key') throw new Error('Set GEMINI_API_KEY in backend/.env');
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { apiVersion: 'v1beta' } });
  const codes = job.tracks.filter(x => x.code !== 'en').map(x => x.code);
  await update({ status: 'transcribing', progress: 5, message: 'Extracting English audio' });
  const duration = await probe(uploadPath);
  const english = path.join(outputDir, 'english.mp3');
  if (!(await exists(english))) await command('ffmpeg', ['-y', '-v', 'error', '-i', uploadPath, '-map', '0:a:0', '-vn', '-c:a', 'libmp3lame', '-q:a', '3', english]);
  const bed = await separateBackground(uploadPath, outputDir, duration, update);
  await update({ progress: 18, message: 'Gemini is transcribing and translating' });
  const segmentsFile = path.join(outputDir, 'segments.json');
  let segments;
  if (await exists(segmentsFile)) segments = JSON.parse(await readFile(segmentsFile, 'utf8'));
  else {
    const uploaded = await ai.files.upload({ file: english, config: { mimeType: 'audio/mpeg' } });
    const translations = Object.fromEntries(codes.map(code => [code, { type: Type.STRING }]));
    const schema = { type: Type.ARRAY, items: { type: Type.OBJECT, properties: {
      start_sec: { type: Type.NUMBER }, end_sec: { type: Type.NUMBER }, english_text: { type: Type.STRING },
      translations: { type: Type.OBJECT, properties: translations, required: codes }
    }, required: ['start_sec', 'end_sec', 'english_text', 'translations'] } };
    try {
      const response = await ai.models.generateContent({
        model,
        contents: createUserContent([createPartFromUri(uploaded.uri, uploaded.mimeType),
          `Accurately transcribe the English audio with exact start/end timestamps in seconds. Preserve domain and technical terms naturally. Translate every speech segment into ${codes.map(code => `${names[code]} (${code})`).join(', ')}. Keep syllable counts concise so spoken dubbing fits within each end_sec - start_sec. Return every audible speech segment in chronological order. Video duration is ${duration.toFixed(3)} seconds.`]),
        config: { responseMimeType: 'application/json', responseSchema: schema }
      });
      segments = JSON.parse(response.text);
    } finally { if (uploaded.name) await ai.files.delete({ name: uploaded.name }).catch(() => {}); }
  }
  if (!Array.isArray(segments) || !segments.length) throw new Error('Gemini returned no segments.');
  let previousEnd = 0;
  for (const s of segments) {
    if (!Number.isFinite(s.start_sec) || !Number.isFinite(s.end_sec) || s.start_sec < previousEnd - 0.02 || s.end_sec <= s.start_sec || s.end_sec > duration + 0.1 || typeof s.english_text !== 'string' || codes.some(code => typeof s.translations?.[code] !== 'string')) throw new Error('Gemini returned invalid or overlapping timestamped segments.');
    s.start_sec = Math.max(0, s.start_sec); s.end_sec = Math.min(duration, s.end_sec);
    previousEnd = s.end_sec;
  }
  await writeFile(segmentsFile, JSON.stringify(segments, null, 2));
  await Promise.all(['en', ...codes].map(code => writeFile(path.join(outputDir, `sub_${code}.vtt`), vtt(segments, code))));
  await update({ status: 'generating_audio', progress: 30, message: 'Generating dubbed voices' });
  let done = 0;
  const total = codes.length * segments.length;
  for (const code of codes) await generateTrack(ai, code, segments, duration, outputDir, async () => {
    done++;
    await update({ progress: 30 + Math.floor(done / total * 50), message: `Generating voices: ${done}/${total} clips` });
  });
  await update({ status: 'packaging_hls', progress: 82, message: 'Mixing dubbed dialogue with music and effects' });
  await mixBackground(outputDir, codes, duration, bed);
  await update({ status: 'packaging_hls', progress: 90, message: 'Packaging synchronized HLS renditions' });
  await packageHls(uploadPath, outputDir, codes);
  await update({ status: 'ready', progress: 100, message: 'Ready to play' });
}
