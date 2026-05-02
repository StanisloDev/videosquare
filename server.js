const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const os = require('os');

ffmpeg.setFfmpegPath(ffmpegStatic);

const app = express();
const PORT = process.env.PORT || 3000;

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// Multer — store uploads in temp dir
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const tmpDir = path.join(os.tmpdir(), 'vsq_' + uuidv4());
    fs.mkdirSync(tmpDir, { recursive: true });
    req.uploadDir = req.uploadDir || tmpDir;
    cb(null, req.uploadDir);
  },
  filename: (req, file, cb) => {
    // Preserve original name but sanitize
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, safe);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }, // 2 GB per file
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('video/')) cb(null, true);
    else cb(new Error('Only video files allowed'));
  }
});

// ─── SSE progress tracking ───────────────────────────────────────────────────
const jobs = new Map(); // jobId → { clients: [], files: [], done: false, error: null }

app.get('/progress/:jobId', (req, res) => {
  const { jobId } = req.params;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const job = jobs.get(jobId);
  if (!job) {
    res.write(`data: ${JSON.stringify({ error: 'Job not found' })}\n\n`);
    res.end();
    return;
  }

  job.clients.push(res);
  req.on('close', () => {
    job.clients = job.clients.filter(c => c !== res);
  });
});

function broadcast(jobId, data) {
  const job = jobs.get(jobId);
  if (!job) return;
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  job.clients.forEach(client => {
    try { client.write(msg); } catch {}
  });
}

// ─── Convert endpoint ─────────────────────────────────────────────────────────
app.post('/convert', upload.array('videos', 50), async (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No video files uploaded' });
  }

  const jobId = uuidv4();
  const outDir = path.join(os.tmpdir(), 'vsq_out_' + jobId);
  fs.mkdirSync(outDir, { recursive: true });

  jobs.set(jobId, { clients: [], files: req.files, done: false, error: null });

  // Respond immediately with jobId
  res.json({ jobId });

  // Process in background
  processVideos(jobId, req.files, outDir, req.uploadDir);
});

async function processVideos(jobId, files, outDir, uploadDir) {
  broadcast(jobId, { type: 'start', total: files.length });

  const outputPaths = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const baseName = path.parse(file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')).name;
    const outPath = path.join(outDir, `SQ_${baseName}.mp4`);

    broadcast(jobId, {
      type: 'file_start',
      index: i,
      total: files.length,
      name: file.originalname
    });

    try {
      await convertToSquare(file.path, outPath, (progress) => {
        broadcast(jobId, {
          type: 'progress',
          index: i,
          total: files.length,
          name: file.originalname,
          percent: progress.percent || 0,
          timemark: progress.timemark || '0:00'
        });
      });
      outputPaths.push(outPath);
      broadcast(jobId, { type: 'file_done', index: i, total: files.length, name: file.originalname });
    } catch (err) {
      broadcast(jobId, { type: 'file_error', index: i, name: file.originalname, message: err.message });
    }
  }

  if (outputPaths.length === 0) {
    broadcast(jobId, { type: 'error', message: 'All files failed to convert' });
    cleanup(uploadDir);
    return;
  }

  // Create ZIP
  broadcast(jobId, { type: 'zipping' });
  const zipPath = path.join(os.tmpdir(), `VideoSquare_${jobId}.zip`);

  try {
    await createZip(outputPaths, zipPath);
    broadcast(jobId, { type: 'done', downloadUrl: `/download/${jobId}` });

    // Store zip path for download
    const job = jobs.get(jobId);
    if (job) job.zipPath = zipPath;

    // Cleanup uploads & individual outputs after 10 min
    setTimeout(() => {
      cleanup(uploadDir);
      cleanup(outDir);
      cleanup(zipPath);
      jobs.delete(jobId);
    }, 10 * 60 * 1000);

  } catch (err) {
    broadcast(jobId, { type: 'error', message: 'Failed to create ZIP: ' + err.message });
    cleanup(uploadDir);
    cleanup(outDir);
  }
}

function convertToSquare(inputPath, outputPath, onProgress) {
  return new Promise((resolve, reject) => {
    // Get video dimensions first
    ffmpeg.ffprobe(inputPath, (err, metadata) => {
      if (err) return reject(new Error('Cannot read video: ' + err.message));

      const stream = metadata.streams.find(s => s.codec_type === 'video');
      if (!stream) return reject(new Error('No video stream found'));

      const w = stream.width;
      const h = stream.height;
      const side = Math.max(w, h); // never downscale

      // Stretch to exact square
      const filter = `scale=${side}:${side}:flags=lanczos`;

      ffmpeg(inputPath)
        .videoFilters(filter)
        .videoCodec('libx264')
        .addOption('-crf', '23')
        .addOption('-preset', 'fast')
        .audioCodec('copy')
        .output(outputPath)
        .on('progress', onProgress)
        .on('end', resolve)
        .on('error', reject)
        .run();
    });
  });
}

function createZip(filePaths, zipPath) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 0 } }); // no compression — videos already compressed

    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);

    filePaths.forEach(fp => {
      archive.file(fp, { name: path.basename(fp) });
    });

    archive.finalize();
  });
}

// ─── Download endpoint ────────────────────────────────────────────────────────
app.get('/download/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job || !job.zipPath || !fs.existsSync(job.zipPath)) {
    return res.status(404).send('File not found or expired');
  }
  res.download(job.zipPath, 'VideoSquare_results.zip');
});

// ─── Helpers ──────────────────────────────────────────────────────────────────
function cleanup(target) {
  try {
    const stat = fs.statSync(target);
    if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
    else fs.unlinkSync(target);
  } catch {}
}

app.listen(PORT, () => {
  console.log(`\n✅ VideoSquare server running at http://localhost:${PORT}\n`);
});
