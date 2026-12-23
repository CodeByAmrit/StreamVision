const crypto = require("crypto");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const cluster = require("cluster");
const logger = require("./logger");

const STREAM_DURATION_LIMIT = (parseInt(process.env.STREAM_AUTO_STOP_MINUTES) || 120) * 60 * 1000; // Default 2 hours
const streamDir = path.join(__dirname, "..", "streams");

// In-memory store of active FFmpeg streams (Only populated in Primary/Master process)
const activeStreams = new Map();

// Pending requests in Worker processes
const pendingRequests = new Map();

if (cluster.isWorker) {
  process.on("message", (msg) => {
    if (msg.type === "STREAM_STARTED_RES" || msg.type === "GET_ALL_STREAMS_RES") {
      const pending = pendingRequests.get(msg.msgId);
      if (pending) {
        pendingRequests.delete(msg.msgId);
        if (msg.error) pending.reject(new Error(msg.error));
        else pending.resolve(msg.result);
      }
    }
  });
}

/**
 * Setup IPC handlers for the Primary (Master) process.
 * Should be called once in cluster.js if cluster.isMaster.
 */
function setupPrimaryHandlers(worker) {
  worker.on("message", async (msg) => {
    try {
      if (msg.type === "START_STREAM_REQ") {
        const result = await startHlsStream(msg.rtspUrl, msg.cameraId, msg.dvrId);
        worker.send({ type: "STREAM_STARTED_RES", msgId: msg.msgId, result });
      } else if (msg.type === "GET_ALL_STREAMS_REQ") {
        const streamArray = Array.from(activeStreams.values()).map((s) => ({
          rtspUrl: s.rtspUrl,
          hlsUrl: s.hlsUrl,
          cameraId: s.cameraId,
          dvrId: s.dvrId,
          startedAt: s.startedAt,
        }));
        worker.send({ type: "GET_ALL_STREAMS_RES", msgId: msg.msgId, result: streamArray });
      } else if (msg.type === "RESET_TIMEOUT_REQ") {
        resetStreamTimeout(msg.streamId);
      } else if (msg.type === "STOP_STREAM_REQ") {
        stopHlsStream(msg.rtspUrl);
      }
    } catch (err) {
      if (msg.msgId) {
        worker.send({ type: "STREAM_STARTED_RES", msgId: msg.msgId, error: err.message });
      }
    }
  });
}

function hashRtspUrl(rtspUrl) {
  return crypto.createHash("md5").update(rtspUrl).digest("hex");
}

function redactStreamUrls(message) {
  return message.replace(/\b(?:rtsps?|rtmp|tcp):\/\/[^\s'"]+/gi, (url) => {
    const scheme = url.slice(0, url.indexOf("://"));
    return `${scheme}://[redacted]`;
  });
}

function waitForFile(filePath, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const interval = setInterval(() => {
      if (fs.existsSync(filePath)) {
        clearInterval(interval);
        resolve(true);
      } else if (Date.now() - startTime > timeoutMs) {
        clearInterval(interval);
        logger.warn(`Timeout waiting for file: ${filePath}`);
        resolve(false);
      }
    }, 500); // Check every 500ms
  });
}

function getStreamById(rtspUrl) {
  const streamId = hashRtspUrl(rtspUrl);
  return activeStreams.get(streamId);
}

async function getAllStreams() {
  if (cluster.isWorker) {
    return new Promise((resolve) => {
      const msgId = crypto.randomUUID();
      // On error/rejection, we just return empty array so UI doesn't crash
      pendingRequests.set(msgId, { resolve, reject: resolve });
      process.send({ type: "GET_ALL_STREAMS_REQ", msgId });

      // Auto-resolve empty if master hangs
      setTimeout(() => {
        if (pendingRequests.has(msgId)) {
          pendingRequests.delete(msgId);
          resolve([]);
        }
      }, 2000);
    });
  }
  return Array.from(activeStreams.values());
}

async function startHlsStream(rtspUrl, cameraId, dvrId) {
  if (cluster.isWorker) {
    return new Promise((resolve, reject) => {
      const msgId = crypto.randomUUID();
      pendingRequests.set(msgId, { resolve, reject });
      process.send({ type: "START_STREAM_REQ", rtspUrl, cameraId, dvrId, msgId });
    });
  }

  if (!rtspUrl || !rtspUrl.startsWith("rtsp://")) {
    throw new Error("Invalid RTSP URL");
  }

  const streamId = hashRtspUrl(rtspUrl);

  // Check if stream is already active
  if (activeStreams.has(streamId)) {
    const session = activeStreams.get(streamId);
    // Safety: Verify FFmpeg process is actually alive before returning the URL
    if (session.ffmpeg && (session.ffmpeg.exitCode !== null || session.ffmpeg.killed)) {
      logger.warn(`Stale stream entry detected for ${streamId} (FFmpeg dead). Re-initializing.`);
      activeStreams.delete(streamId);
    } else {
      return { hlsUrl: session.hlsUrl, isNew: false };
    }
  }

  const sessionTimestamp = Date.now();
  const outputPath = path.join(streamDir, streamId, String(sessionTimestamp));
  const hlsUrl = `/hls/${streamId}/${sessionTimestamp}/index.m3u8`;
  const playlistPath = path.join(outputPath, "index.m3u8");

  try {
    if (!fs.existsSync(streamDir)) {
      fs.mkdirSync(streamDir, { recursive: true });
    }

    // Clean start: Remove EVERYTHING inside the parent streamId directory
    // This ensures no old session fragments or playlists confuse the frontend/Nginx
    const parentPath = path.join(streamDir, streamId);
    if (fs.existsSync(parentPath)) {
      try {
        fs.rmSync(parentPath, { recursive: true, force: true });
        logger.info(`Cleared old session data for stream ${streamId}`);
      } catch (err) {
        logger.error(`Failed to clear old session data for ${streamId}:`, err);
      }
    }

    // Now recreate necessary paths
    fs.mkdirSync(parentPath, { recursive: true });
    fs.mkdirSync(outputPath, { recursive: true });
  } catch (err) {
    logger.error(`Error preparing directories for stream ${streamId}:`, err);
    throw new Error("Failed to prepare stream directories");
  }

  const ffmpeg = spawn("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-rtsp_transport",
    "tcp",
    "-probesize",
    "32",
    "-fflags",
    "nobuffer+flush_packets",
    "-flags",
    "low_delay",
    "-use_wallclock_as_timestamps",
    "1",
    "-i",
    rtspUrl,
    "-c:v",
    "copy",
    "-fps_mode",
    "passthrough",
    "-f",
    "hls",
    "-hls_time",
    "1",
    "-hls_list_size",
    "3",
    "-hls_flags",
    "delete_segments+omit_endlist+program_date_time",
    "-hls_segment_type",
    "mpegts",
    "-hls_segment_filename",
    `${outputPath}/segment_%03d.ts`,
    playlistPath,
  ]);

  let stderrBuffer = "";
  ffmpeg.stderr.on("data", (chunk) => {
    stderrBuffer += chunk.toString();
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() || "";

    for (const line of lines) {
      if (line.trim()) {
        logger.error(
          `[FFmpeg camera ${cameraId || "Unknown"}] ${redactStreamUrls(line)}`
        );
      }
    }
  });

  ffmpeg.on("error", (err) => {
    logger.error(
      `[FFmpeg camera ${cameraId || "Unknown"}] Failed to start: ${err.message}`
    );
  });

  ffmpeg.on("close", (code) => {
    if (stderrBuffer.trim()) {
      logger.error(
        `[FFmpeg camera ${cameraId || "Unknown"}] ${redactStreamUrls(stderrBuffer.trim())}`
      );
    }
    logger.info(
      `FFmpeg stream for camera ${cameraId || "Unknown"} (DVR ${dvrId || "Unknown"}) exited with code ${code}`
    );
    const activeStream = activeStreams.get(streamId);
    if (activeStream && activeStream.ffmpeg === ffmpeg) {
      clearTimeout(activeStream.timeout);
      activeStreams.delete(streamId);
    }
    try {
      if (fs.existsSync(outputPath)) {
        fs.rmSync(outputPath, { recursive: true, force: true });
      }
      // Cleanup parent directory if empty
      const parentPath = path.join(streamDir, streamId);
      if (fs.existsSync(parentPath) && fs.readdirSync(parentPath).length === 0) {
        fs.rmdirSync(parentPath);
      }
    } catch (e) {
      logger.error(`Failed to cleanup stream output directory ${outputPath}:`, e);
    }
  });

  activeStreams.set(streamId, {
    ffmpeg,
    rtspUrl,
    hlsUrl,
    cameraId,
    dvrId,
    startedAt: new Date(),
    timeout: null,
    playlistPath,
  });

  resetStreamTimeout(streamId);
  logger.info(`🎥 Started serving Camera ID: ${cameraId || 'Unknown'} (DVR ID: ${dvrId || 'Unknown'}) at stream ID: ${streamId}`);
  return { hlsUrl, isNew: true };
}

function resetStreamTimeout(streamId) {
  if (cluster.isWorker) {
    process.send({ type: "RESET_TIMEOUT_REQ", streamId });
    return true;
  }

  const stream = activeStreams.get(streamId);
  if (stream) {
    if (stream.timeout) {
      clearTimeout(stream.timeout);
    }

    stream.timeout = setTimeout(() => {
      logger.info(
        `Auto-stopping stream ${streamId} after ${STREAM_DURATION_LIMIT / 60000} minutes of inactivity`
      );
      stream.ffmpeg.kill("SIGINT");
    }, STREAM_DURATION_LIMIT);

    return true;
  }
  return false;
}

function stopHlsStream(rtspUrl) {
  if (cluster.isWorker) {
    process.send({ type: "STOP_STREAM_REQ", rtspUrl });
    return true;
  }

  const streamId = hashRtspUrl(rtspUrl);
  const stream = activeStreams.get(streamId);

  if (stream) {
    stream.ffmpeg.kill("SIGINT");
    clearTimeout(stream.timeout);
    return true;
  }
  return false;
}

function cleanupAll() {
  if (cluster.isWorker) return; // Only master cleans up global processes

  logger.info("Cleaning up all active streams and removing streams directory...");
  for (const [streamId, stream] of activeStreams) {
    logger.info(`Stopping stream ${streamId}`);
    stream.ffmpeg.kill("SIGINT");
    clearTimeout(stream.timeout);
  }
  activeStreams.clear();

  try {
    if (fs.existsSync(streamDir)) {
      fs.rmSync(streamDir, { recursive: true, force: true });
      logger.info("Streams directory deleted successfully.");
    }
  } catch (err) {
    logger.error("Error during global streams cleanup:", err);
  }
}

// Watchdog to kill FFmpeg processes that have hung (playlist not updated for 15s)
if (!cluster.isWorker) {
  setInterval(() => {
    const now = Date.now();
    for (const [streamId, stream] of activeStreams.entries()) {
      try {
        if (stream.playlistPath && fs.existsSync(stream.playlistPath)) {
          const stats = fs.statSync(stream.playlistPath);
          if (now - stats.mtimeMs > 15000) {
            logger.warn(`Watchdog: Stream ${streamId} is hung (playlist stale for >15s). Killing FFmpeg.`);
            stream.ffmpeg.kill("SIGKILL");
          }
        }
      } catch (err) {
        // ignore fs errors if file is deleted during iteration
      }
    }
  }, 10000);
}

module.exports = {
  getStreamById,
  getAllStreams,
  startHlsStream,
  stopHlsStream,
  cleanupAll,
  resetStreamTimeout,
  hashRtspUrl,
  setupPrimaryHandlers,
};
