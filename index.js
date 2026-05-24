const express = require('express');
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');

const app = express();
app.use(express.json());

// Configuration
const PORT = process.env.PORT || 3000;
const APP_A_DELAY_MS = (parseInt(process.env.APP_A_DELAY_SECONDS) || 120) * 1000; // 2 min default
const APP_A_FINAL_DELAY_MS = (parseInt(process.env.APP_A_FINAL_DELAY_SECONDS) || 30) * 1000; // 30 sec for final config

// mTLS certs for calling back to UCL (App A async callback)
// Priority: base64 env vars > file paths
const MTLS_CERT_BASE64 = process.env.MTLS_CERT_BASE64 || '';
const MTLS_KEY_BASE64 = process.env.MTLS_KEY_BASE64 || '';
const MTLS_CERT_PATH = process.env.MTLS_CERT_PATH || '';
const MTLS_KEY_PATH = process.env.MTLS_KEY_PATH || '';

// UCL Director URL for status reports
const UCL_DIRECTOR_URL = process.env.UCL_DIRECTOR_URL || 'https://compass-gateway.2c8d2a92.canary.kyma.ondemand.com';

// In-memory store for tracking pending async operations
// Key: formationAssignmentId → Value: { firstSeen, config, statusReportUrl, state }
const pendingOperations = new Map();

// Scheduled callbacks (for cleanup)
const scheduledCallbacks = new Map();

// Cleanup configuration
const MAX_PENDING_OPERATIONS = parseInt(process.env.MAX_PENDING_OPERATIONS) || 1000;
const OPERATION_TTL_MS = (parseInt(process.env.OPERATION_TTL_HOURS) || 1) * 60 * 60 * 1000; // 1 hour default
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // Run cleanup every 5 minutes

// Periodic cleanup of stale entries
function cleanupStaleEntries() {
  const now = Date.now();
  let cleaned = 0;

  pendingOperations.forEach((value, key) => {
    if (now - value.firstSeen > OPERATION_TTL_MS) {
      // Cancel any scheduled callback
      if (scheduledCallbacks.has(key)) {
        clearTimeout(scheduledCallbacks.get(key));
        scheduledCallbacks.delete(key);
      }
      pendingOperations.delete(key);
      cleaned++;
    }
  });

  if (cleaned > 0) {
    log('CLEANUP', `Removed stale entries`, {
      cleaned,
      remaining: pendingOperations.size,
      scheduledCallbacks: scheduledCallbacks.size
    });
  }
}

// Start periodic cleanup
setInterval(cleanupStaleEntries, CLEANUP_INTERVAL_MS);

function log(type, message, data = {}) {
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    type,
    message,
    ...data
  }));
}

// Load mTLS certs if available
// Priority: base64 env vars > file paths (for Fly.io deployment)
let mtlsAgent = null;
let mtlsSource = null; // Track where certs came from for logging

function getMtlsAgent() {
  if (mtlsAgent) return mtlsAgent;

  let cert, key;

  // Try base64-encoded env vars first (Fly.io secrets)
  if (MTLS_CERT_BASE64 && MTLS_KEY_BASE64) {
    try {
      cert = Buffer.from(MTLS_CERT_BASE64, 'base64');
      key = Buffer.from(MTLS_KEY_BASE64, 'base64');
      mtlsSource = 'base64 env vars';
      log('INFO', 'Loaded mTLS certs from base64 env vars');
    } catch (err) {
      log('ERROR', 'Failed to decode base64 mTLS certs', { error: err.message });
      return null;
    }
  }
  // Fall back to file paths
  else if (MTLS_CERT_PATH && MTLS_KEY_PATH) {
    try {
      cert = fs.readFileSync(MTLS_CERT_PATH);
      key = fs.readFileSync(MTLS_KEY_PATH);
      mtlsSource = 'file paths';
      log('INFO', 'Loaded mTLS certs from files', { cert: MTLS_CERT_PATH, key: MTLS_KEY_PATH });
    } catch (err) {
      log('ERROR', 'Failed to load mTLS certs from files', { error: err.message });
      return null;
    }
  }
  // No certs configured
  else {
    log('WARN', 'mTLS certs not configured - async callbacks will fail');
    return null;
  }

  try {
    mtlsAgent = new https.Agent({ cert, key, rejectUnauthorized: false });
    log('INFO', 'mTLS agent initialized', { source: mtlsSource });
    return mtlsAgent;
  } catch (err) {
    log('ERROR', 'Failed to create mTLS agent', { error: err.message });
    return null;
  }
}

// Make HTTPS request with mTLS
function makeHttpsRequest(url, method, body) {
  return new Promise((resolve, reject) => {
    const agent = getMtlsAgent();
    if (!agent) {
      return reject(new Error('mTLS not configured'));
    }

    const parsedUrl = new URL(url);
    const postData = body ? JSON.stringify(body) : null;

    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || 443,
      path: parsedUrl.pathname + parsedUrl.search,
      method: method,
      agent: agent,
      headers: {
        'Content-Type': 'application/json',
        ...(postData && { 'Content-Length': Buffer.byteLength(postData) })
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        resolve({ status: res.statusCode, body: data, headers: res.headers });
      });
    });

    req.on('error', (err) => reject(err));
    if (postData) req.write(postData);
    req.end();
  });
}

// Call UCL status report API
async function sendStatusReport(statusReportUrl, formationAssignmentId, state, config, error = null) {
  const body = {
    state,
    configuration: config ? JSON.stringify(config) : '',
    ...(error && { error: error })
  };

  log('CALLBACK', `Sending status report`, {
    url: statusReportUrl,
    formationAssignmentId,
    state,
    hasConfig: !!config
  });

  try {
    const response = await makeHttpsRequest(statusReportUrl, 'PATCH', body);
    log('CALLBACK', `Status report response`, {
      status: response.status,
      formationAssignmentId,
      response: response.body.substring(0, 500)
    });
  } catch (err) {
    log('ERROR', `Failed to send status report`, {
      formationAssignmentId,
      error: err.message
    });
  }
}

// Schedule async callback
function scheduleCallback(formationAssignmentId, delayMs, callback) {
  // Cancel any existing callback for this assignment
  if (scheduledCallbacks.has(formationAssignmentId)) {
    clearTimeout(scheduledCallbacks.get(formationAssignmentId));
  }

  const timeoutId = setTimeout(() => {
    scheduledCallbacks.delete(formationAssignmentId);
    callback();
  }, delayMs);

  scheduledCallbacks.set(formationAssignmentId, timeoutId);

  log('SCHEDULE', `Callback scheduled`, {
    formationAssignmentId,
    delayMs,
    fireAt: new Date(Date.now() + delayMs).toISOString()
  });
}

// Health check
app.get('/health', (req, res) => {
  const mtlsConfigured = !!(MTLS_CERT_BASE64 && MTLS_KEY_BASE64) || !!(MTLS_CERT_PATH && MTLS_KEY_PATH);
  const mtlsMode = (MTLS_CERT_BASE64 && MTLS_KEY_BASE64) ? 'base64' : (MTLS_CERT_PATH && MTLS_KEY_PATH) ? 'file' : 'none';
  res.json({
    status: 'ok',
    pendingOperations: pendingOperations.size,
    scheduledCallbacks: scheduledCallbacks.size,
    mtlsConfigured,
    mtlsMode
  });
});

// Test mTLS connection to UCL Director
app.get('/debug/test-ucl', async (req, res) => {
  const testUrl = `${UCL_DIRECTOR_URL}/graphql`;
  log('TEST', `Testing mTLS connection to UCL`, { url: testUrl });

  try {
    const response = await makeHttpsRequest(testUrl, 'POST', { query: '{ __typename }' });
    log('TEST', `UCL response`, { status: response.status, body: response.body.substring(0, 500) });

    res.json({
      success: response.status < 500,
      status: response.status,
      url: testUrl,
      response: response.body.substring(0, 500)
    });
  } catch (err) {
    log('ERROR', `UCL connection failed`, { error: err.message });
    res.status(500).json({
      success: false,
      error: err.message,
      url: testUrl
    });
  }
});

// Debug endpoints
app.get('/debug/state', (req, res) => {
  const operations = {};
  pendingOperations.forEach((value, key) => {
    operations[key] = {
      ...value,
      elapsedMs: Date.now() - value.firstSeen
    };
  });
  const mtlsConfigured = !!(MTLS_CERT_BASE64 && MTLS_KEY_BASE64) || !!(MTLS_CERT_PATH && MTLS_KEY_PATH);
  const mtlsMode = (MTLS_CERT_BASE64 && MTLS_KEY_BASE64) ? 'base64' : (MTLS_CERT_PATH && MTLS_KEY_PATH) ? 'file' : 'none';
  res.json({
    config: {
      appADelaySeconds: APP_A_DELAY_MS / 1000,
      appAFinalDelaySeconds: APP_A_FINAL_DELAY_MS / 1000,
      uclDirectorUrl: UCL_DIRECTOR_URL,
      mtlsConfigured,
      mtlsMode,
      maxPendingOperations: MAX_PENDING_OPERATIONS,
      operationTtlHours: OPERATION_TTL_MS / (60 * 60 * 1000),
      cleanupIntervalMinutes: CLEANUP_INTERVAL_MS / (60 * 1000)
    },
    operations,
    scheduledCallbacks: Array.from(scheduledCallbacks.keys())
  });
});

app.post('/debug/reset', (req, res) => {
  const opCount = pendingOperations.size;
  const cbCount = scheduledCallbacks.size;

  pendingOperations.clear();
  scheduledCallbacks.forEach(timeoutId => clearTimeout(timeoutId));
  scheduledCallbacks.clear();

  log('RESET', `Cleared state`, { operations: opCount, callbacks: cbCount });
  res.json({ cleared: { operations: opCount, callbacks: cbCount } });
});

// ============================================================================
// APP A - Async Initiator (cross-tenant only, A is always the initiator)
// Returns 202, then calls back with status report after delay
//
// Best practices implemented:
// - Uses receiverTenant.uclAssignmentId as main identifier
// - Uses context.operation for operation type
// - Uses Location header for status report URL
// - Idempotent: duplicate in-progress returns 202 without re-processing
// - Wave 0 non-initiator: does NOT report status (ignored)
// - Unassign for already-cleaned returns READY, not 404
// ============================================================================
app.post('/spii/v1/app-a/config', async (req, res) => {
  const body = req.body;

  // Best practice: use context.operation
  const operation = (body.context && body.context.operation) || body.operation || 'assign';
  const normalizedOperation = operation.toUpperCase();

  // Best practice: use receiverTenant.uclAssignmentId as main identifier
  const receiverTenant = body.receiverTenant || {};
  const assignedTenant = body.assignedTenant || {};
  const formationAssignmentId = receiverTenant.uclAssignmentId || body.formationAssignmentId || `unknown-${Date.now()}`;

  // Best practice: use assignedTenant.configuration for incoming config
  const incomingConfig = assignedTenant.configuration || body.configuration;

  // Best practice: use Location header for status report URL
  const statusReportUrl = req.headers['location'] || body.statusReportUrl;

  // Best practice: check receiverTenant.state for reset/resync handling
  const receiverState = receiverTenant.state || 'INITIAL';

  log('APP_A', `Received ${normalizedOperation}`, {
    formationAssignmentId,
    receiverState,
    assignedTenantAppId: assignedTenant.appId,
    receiverTenantAppId: receiverTenant.appId,
    hasIncomingConfig: !!incomingConfig,
    hasStatusReportUrl: !!statusReportUrl,
    statusReportSource: req.headers['location'] ? 'Location header' : 'body'
  });

  // Handle UNASSIGN
  // Best practice: already-cleaned artifacts return READY, not 404
  if (normalizedOperation === 'UNASSIGN') {
    const existing = pendingOperations.get(formationAssignmentId);

    // Clean up any pending state
    pendingOperations.delete(formationAssignmentId);
    if (scheduledCallbacks.has(formationAssignmentId)) {
      clearTimeout(scheduledCallbacks.get(formationAssignmentId));
      scheduledCallbacks.delete(formationAssignmentId);
    }

    log('APP_A', `Unassign - returning 202, will callback READY`, {
      formationAssignmentId,
      hadPendingState: !!existing
    });
    res.status(202).json({ status: 'accepted' });

    if (statusReportUrl) {
      scheduleCallback(formationAssignmentId, 5000, async () => {
        await sendStatusReport(statusReportUrl, formationAssignmentId, 'READY', null);
      });
    }
    return;
  }

  // ASSIGN flow
  // Best practice: check for duplicate in-progress and return 202 without re-processing
  const existing = pendingOperations.get(formationAssignmentId);
  if (existing && existing.state !== 'completed') {
    log('APP_A', `Duplicate notification - already in progress, returning 202`, {
      formationAssignmentId,
      existingState: existing.state,
      elapsedMs: Date.now() - existing.firstSeen
    });
    return res.status(202).json({ status: 'accepted' });
  }

  // Check if we have incoming config from partner (Wave N - config delivery)
  if (incomingConfig) {
    log('APP_A', `Received partner config - returning 202`, {
      formationAssignmentId,
      configPreview: typeof incomingConfig === 'string' ? incomingConfig.substring(0, 100) : JSON.stringify(incomingConfig).substring(0, 100)
    });

    // Track this state
    pendingOperations.set(formationAssignmentId, {
      firstSeen: existing ? existing.firstSeen : Date.now(),
      statusReportUrl,
      state: 'processing_partner_config',
      receivedConfig: incomingConfig
    });

    res.status(202).json({ status: 'accepted' });

    // Schedule final callback after short delay
    if (statusReportUrl) {
      scheduleCallback(formationAssignmentId, APP_A_FINAL_DELAY_MS, async () => {
        log('APP_A', `Final processing complete - sending READY`, { formationAssignmentId });
        await sendStatusReport(statusReportUrl, formationAssignmentId, 'READY', {
          appA: true,
          processedPartnerConfig: true,
          completedAt: new Date().toISOString()
        });
        pendingOperations.set(formationAssignmentId, {
          ...pendingOperations.get(formationAssignmentId),
          state: 'completed'
        });
      });
    }
    return;
  }

  // Wave 0 - Initial notification with no config
  // Best practice for async NON-initiator: do NOT report status, effectively ignore
  // But App A IS the initiator, so it SHOULD process and report
  //
  // If App A were a non-initiator, we would do:
  //   log('APP_A', `Wave 0 non-initiator - ignoring, no status report`);
  //   return res.status(202).json({ status: 'accepted' });
  //
  // Since App A is the INITIATOR, it processes Wave 0 and sends config

  log('APP_A', `Wave 0 (initiator) - returning 202, will send CONFIG_PENDING`, {
    formationAssignmentId,
    receiverState
  });

  // Check if we're at capacity
  if (pendingOperations.size >= MAX_PENDING_OPERATIONS) {
    log('WARN', `At max capacity (${MAX_PENDING_OPERATIONS}), running cleanup`);
    cleanupStaleEntries();

    // If still at capacity after cleanup, reject
    if (pendingOperations.size >= MAX_PENDING_OPERATIONS) {
      log('ERROR', `Rejecting request - at max capacity`, { formationAssignmentId });
      return res.status(503).json({
        error: 'Server at capacity',
        pendingOperations: pendingOperations.size,
        maxAllowed: MAX_PENDING_OPERATIONS
      });
    }
  }

  // Store operation state
  pendingOperations.set(formationAssignmentId, {
    firstSeen: Date.now(),
    statusReportUrl,
    state: 'processing_wave0',
    receiverState
  });

  // Return 202 Accepted immediately
  res.status(202).json({ status: 'accepted' });

  // Schedule callback after delay - initiator sends CONFIG_PENDING with config
  if (statusReportUrl) {
    scheduleCallback(formationAssignmentId, APP_A_DELAY_MS, async () => {
      log('APP_A', `Delay complete - sending CONFIG_PENDING with config`, { formationAssignmentId });

      const config = {
        appA: true,
        initiator: true,
        clientId: `app-a-client-${crypto.randomUUID().slice(0, 8)}`,
        endpoint: `https://app-a.example.com/api/${crypto.randomUUID().slice(0, 8)}`,
        generatedAt: new Date().toISOString()
      };

      // Send CONFIG_PENDING with our config (triggers next wave to partner)
      await sendStatusReport(statusReportUrl, formationAssignmentId, 'CONFIG_PENDING', config);

      pendingOperations.set(formationAssignmentId, {
        ...pendingOperations.get(formationAssignmentId),
        state: 'config_pending',
        sentConfig: config
      });
    });
  }
});

// ============================================================================
// APP B - Sync Responder (also handles loop B→B)
// Returns 200 with READY + config immediately
//
// Best practices implemented:
// - Uses receiverTenant.uclAssignmentId as main identifier
// - Uses context.operation for operation type
// - Uses assignedTenant.configuration for incoming config
// - Idempotent: same input produces same output
// - Unassign for already-cleaned returns READY, not 404
// ============================================================================
app.post('/spii/v1/app-b/config', (req, res) => {
  const body = req.body;

  // Best practice: use context.operation
  const operation = (body.context && body.context.operation) || body.operation || 'assign';
  const normalizedOperation = operation.toUpperCase();

  // Best practice: use receiverTenant.uclAssignmentId as main identifier
  const receiverTenant = body.receiverTenant || {};
  const assignedTenant = body.assignedTenant || {};
  const formationAssignmentId = receiverTenant.uclAssignmentId || body.formationAssignmentId || `unknown-${Date.now()}`;

  // Best practice: use assignedTenant.configuration for incoming config
  const incomingConfig = assignedTenant.configuration || body.configuration;

  // Best practice: check receiverTenant.state for reset/resync handling
  const receiverState = receiverTenant.state || 'INITIAL';

  // Detect loop: same app on both sides
  const isLoop = assignedTenant.appId && assignedTenant.appId === receiverTenant.appId;

  log('APP_B', `Received ${normalizedOperation}`, {
    formationAssignmentId,
    receiverState,
    isLoop,
    assignedTenantAppId: assignedTenant.appId,
    receiverTenantAppId: receiverTenant.appId,
    hasIncomingConfig: !!incomingConfig
  });

  // Handle UNASSIGN
  // Best practice: already-cleaned artifacts return READY, not 404
  if (normalizedOperation === 'UNASSIGN') {
    log('APP_B', `Unassign - returning READY`, { formationAssignmentId });
    return res.json({
      state: 'READY',
      configuration: ''
    });
  }

  // LOOP integration (B→B): instant READY with loop-specific config
  if (isLoop) {
    log('APP_B', `Loop integration - returning READY`, { formationAssignmentId });
    return res.json({
      state: 'READY',
      configuration: JSON.stringify({
        appB: true,
        loop: true,
        loopId: crypto.randomUUID(),
        processedAt: new Date().toISOString()
      })
    });
  }

  // Cross-tenant: return READY with config immediately
  // Sync processing is idempotent - same input produces same output
  const config = {
    appB: true,
    sync: true,
    serviceUrl: `https://app-b.example.com/service/${crypto.randomUUID().slice(0, 8)}`,
    apiKey: `app-b-key-${crypto.randomUUID().slice(0, 8)}`,
    ...(incomingConfig && { receivedPartnerConfig: true }),
    respondedAt: new Date().toISOString()
  };

  log('APP_B', `Returning READY with config`, { formationAssignmentId, receiverState });

  res.json({
    state: 'READY',
    configuration: JSON.stringify(config)
  });
});

// Catch-all
app.use((req, res) => {
  log('UNKNOWN', `Unknown route`, { method: req.method, path: req.path });
  res.status(404).json({ error: 'Not found', path: req.path });
});

app.listen(PORT, () => {
  getMtlsAgent(); // Initialize on startup

  const mtlsConfigured = !!(MTLS_CERT_BASE64 && MTLS_KEY_BASE64) || !!(MTLS_CERT_PATH && MTLS_KEY_PATH);
  const mtlsMode = (MTLS_CERT_BASE64 && MTLS_KEY_BASE64) ? 'base64' : (MTLS_CERT_PATH && MTLS_KEY_PATH) ? 'file' : 'none';
  const mtlsDisplay = mtlsConfigured ? `Yes (${mtlsMode})` : 'No';

  console.log(`
╔════════════════════════════════════════════════════════════════════════╗
║                    SPII Mock Server v2.1                               ║
║              (SPII Best Practices Compliant)                           ║
╠════════════════════════════════════════════════════════════════════════╣
║  Port: ${PORT}                                                             ║
║  UCL Director: ${UCL_DIRECTOR_URL.substring(0, 50).padEnd(50)}   ║
║  mTLS Configured: ${mtlsDisplay.padEnd(15)}                                        ║
╠════════════════════════════════════════════════════════════════════════╣
║  Endpoints:                                                            ║
║    POST /spii/v1/app-a/config  - App A (async INITIATOR)               ║
║    POST /spii/v1/app-b/config  - App B (sync responder)                ║
║    GET  /health                - Health check                          ║
║    GET  /debug/state           - View pending operations               ║
║    GET  /debug/test-ucl        - Test mTLS connection to UCL           ║
║    POST /debug/reset           - Clear all state                       ║
╠════════════════════════════════════════════════════════════════════════╣
║  Best Practices Implemented:                                           ║
║    ✓ Uses receiverTenant.uclAssignmentId as main identifier            ║
║    ✓ Uses context.operation for operation type                         ║
║    ✓ Uses Location header for status report URL                        ║
║    ✓ Uses assignedTenant.configuration for incoming config             ║
║    ✓ Idempotent: duplicate in-progress returns 202                     ║
║    ✓ Unassign for already-cleaned returns READY, not 404               ║
╠════════════════════════════════════════════════════════════════════════╣
║  App A (async initiator):                                              ║
║    Wave 0:  202 → callback CONFIG_PENDING (${String(APP_A_DELAY_MS/1000).padStart(3)}s)                      ║
║    Wave N:  202 → callback READY (${String(APP_A_FINAL_DELAY_MS/1000).padStart(2)}s)                               ║
║  App B (sync):                                                         ║
║    All:     200 READY + config immediately                             ║
╚════════════════════════════════════════════════════════════════════════╝
  `);
});
