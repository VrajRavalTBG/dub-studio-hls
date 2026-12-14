import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPipeline } from './pipeline.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uploadDir = path.join(root, 'storage', 'uploads');
const processedDir = path.join(root, 'storage', 'processed');
await Promise.all([mkdir(uploadDir, { recursive: true }), mkdir(processedDir, { recursive: true })]);

const languages = { en: 'English', hi: 'Hindi', es: 'Spanish', fr: 'French', de: 'German', ja: 'Japanese' };
const jobs = new Map();
const writes = new Map();
const running = new Set();
for (const id of await readdir(processedDir)) {
  if (!/^[a-f0-9-]{36}$/.test(id)) continue;
  try {
    const job = JSON.parse(await readFile(path.join(processedDir, id, 'job.json'), 'utf8'));
    if (job.status !== 'ready' && job.status !== 'error') {
      job.status = 'error'; job.error = 'Processing was interrupted by a server restart.';
      job.message = job.error;
    }
    jobs.set(id, job);
  } catch { /* Ignore incomplete directories. */ }
}

const app = express();
app.use(cors({ origin: process.env.FRONTEND_ORIGIN || 'http://localhost:5173' }));
app.use(express.json());
app.use('/streams', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.FRONTEND_ORIGIN || 'http://localhost:5173');
  res.setHeader('Cache-Control', 'no-store');
  next();
}, express.static(processedDir, {
  setHeaders(res, file) {
    if (file.endsWith('.m3u8')) res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    if (file.endsWith('.ts')) res.setHeader('Content-Type', 'video/mp2t');
    if (file.endsWith('.aac')) res.setHeader('Content-Type', 'audio/aac');
    if (file.endsWith('.vtt')) res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  }
}));

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 500 * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    cb(null, path.extname(file.originalname).toLowerCase() === '.mp4' && file.mimetype.startsWith('video/'));
  }
});

async function persist(job) {
  const dir = path.join(processedDir, job.videoId);
  const snapshot = JSON.stringify(job, null, 2);
  const previous = writes.get(job.videoId) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    await mkdir(dir, { recursive: true });
    const temp = path.join(dir, 'job.tmp');
    await writeFile(temp, snapshot);
    await rename(temp, path.join(dir, 'job.json'));
  });
  writes.set(job.videoId, next);
  await next;
}

function startJob(job, uploadPath) {
  running.add(job.videoId);
  setImmediate(() => runPipeline({ job, uploadPath, outputDir: path.join(processedDir, job.videoId), update: async patch => {
    Object.assign(job, patch);
    await persist(job);
  }}).catch(async error => {
    console.error(`Job ${job.videoId} failed:`, error);
    Object.assign(job, { status: 'error', message: 'Processing failed', error: error.message });
    await persist(job).catch(console.error);
  }).finally(() => running.delete(job.videoId)));
}

app.post('/api/videos/upload', (req, res, next) => upload.single('video')(req, res, next), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'An MP4 video file is required.' });
  let targets;
  try {
    targets = JSON.parse(req.body.languages);
    if (!Array.isArray(targets) || !targets.length || targets.some(x => !Object.hasOwn(languages, x) || x === 'en') || new Set(targets).size !== targets.length) throw new Error();
  } catch {
    await rm(req.file.path, { force: true });
    return res.status(400).json({ error: 'languages must be a nonempty JSON array of unique target codes: hi, es, fr, de, ja.' });
  }
  const videoId = randomUUID();
  const uploadPath = path.join(uploadDir, `${videoId}.mp4`);
  try {
    await rename(req.file.path, uploadPath);
    const job = {
      videoId, filename: req.file.originalname, status: 'transcribing', progress: 0,
      message: 'Queued for audio extraction', error: null, createdAt: new Date().toISOString(),
      masterUrl: `/streams/${videoId}/master.m3u8`,
      tracks: [{ code: 'en', label: languages.en }, ...targets.map(code => ({ code, label: languages[code] }))]
    };
    jobs.set(videoId, job);
    await persist(job);
    res.status(202).json({ videoId, status: 'transcribing' });
    // The response is sent before any expensive processing starts.
    startJob(job, uploadPath);
  } catch (error) {
    await rm(req.file.path, { force: true }).catch(() => {});
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/videos', (_req, res) => res.json([...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))));
app.get('/api/videos/:videoId', (req, res) => {
  const job = jobs.get(req.params.videoId);
  if (!job) return res.status(404).json({ error: 'Video not found.' });
  res.json(job);
});
app.post('/api/videos/:videoId/retry', async (req, res) => {
  const job = jobs.get(req.params.videoId);
  if (!job) return res.status(404).json({ error: 'Video not found.' });
  if (!['error', 'ready'].includes(job.status) || running.has(job.videoId)) return res.status(409).json({ error: 'Only failed or ready jobs can be reprocessed.' });
  const uploadPath = path.join(uploadDir, `${job.videoId}.mp4`);
  try {
    await stat(uploadPath);
    Object.assign(job, { status: 'transcribing', progress: 0, message: 'Retrying from saved outputs', error: null });
    await persist(job);
    res.status(202).json({ videoId: job.videoId, status: job.status });
    startJob(job, uploadPath);
  } catch {
    res.status(404).json({ error: 'The original upload is missing.' });
  }
});
app.use((error, _req, res, _next) => res.status(error instanceof multer.MulterError ? 400 : 500).json({ error: error.message }));

const port = Number(process.env.PORT || 3001);
app.listen(port, () => console.log(`Dubbing API listening on http://localhost:${port}`));
