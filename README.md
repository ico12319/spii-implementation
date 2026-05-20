# SPII Mock Server

Mock server for testing SPII (Service Provider Integration Interface) flows with BusinessIntegrations.

Supports:
- **App A** — Async initiator (returns 202, calls back after delay) — cross-tenant only
- **App B** — Sync responder (returns 200 READY immediately) — handles both loop and cross-tenant

## Flow Diagram

```
┌─────────────────────────────────────────────────────────────────────────┐
│  LOOP Integration (B→B):                                                │
│  UCL ──► App B: "You have yourself as partner"                          │
│      ◄── App B returns: 200 READY                                       │
│          Assignment B→B: READY (instant)                                │
└─────────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────────┐
│  CROSS-TENANT Integration (A↔B):                                        │
│                                                                         │
│  Wave 1: Initial notification                                           │
│  UCL ──► App A: "You have new partner B"                                │
│      ◄── App A returns: 202 Accepted                                    │
│          Assignment A→B: CONFIG_PENDING                                 │
│                                                                         │
│  ~2 minutes later...                                                    │
│  App A ──► UCL status report: CONFIG_PENDING + config                   │
│                                                                         │
│  Wave 2: Config exchange                                                │
│  UCL ──► App B: "Here's A's config"                                     │
│      ◄── App B returns: 200 READY + config                              │
│          Assignment B→A: READY                                          │
│                                                                         │
│  Wave 3: Final config delivery                                          │
│  UCL ──► App A: "Here's B's config"                                     │
│      ◄── App A returns: 202 Accepted                                    │
│                                                                         │
│  ~30 seconds later...                                                   │
│  App A ──► UCL status report: READY                                     │
│          Assignment A→B: READY                                          │
└─────────────────────────────────────────────────────────────────────────┘
```

## Endpoints

| Endpoint | App Type | Behavior |
|----------|----------|----------|
| `POST /spii/v1/app-a/config` | Async initiator | Cross-tenant: Returns 202, callbacks after delay |
| `POST /spii/v1/app-b/config` | Sync responder | Loop (B→B): Returns 200 READY instantly<br>Cross-tenant: Returns 200 READY + config |

## Local Development

```bash
cd /Users/I763039/Library/CloudStorage/OneDrive-SAPSE/Documents/spii-implementation
npm install

# Run with mTLS certs for async callbacks
MTLS_CERT_PATH=/path/to/cert.pem \
MTLS_KEY_PATH=/path/to/key.pem \
UCL_DIRECTOR_URL=https://compass-gateway.xxx.kyma.ondemand.com \
npm start
```

Example with canary certs:
```bash
MTLS_CERT_PATH=~/Downloads/canary-client-certificate-chain.pem \
MTLS_KEY_PATH=~/Downloads/key.pem \
UCL_DIRECTOR_URL=https://compass-gateway.2c8d2a92.canary.kyma.ondemand.com \
APP_A_DELAY_SECONDS=120 \
APP_A_FINAL_DELAY_SECONDS=30 \
npm start
```

## Testing

```bash
# App B - Loop (same appId both sides) - returns 200 READY
curl -X POST http://localhost:3000/spii/v1/app-b/config \
  -H "Content-Type: application/json" \
  -d '{
    "operation": "ASSIGN",
    "formationAssignmentId": "loop-123",
    "assignedTenant": {"appId": "app-b-id"},
    "receiverTenant": {"appId": "app-b-id"}
  }'

# App B - Cross-tenant (different appIds) - returns 200 READY + config
curl -X POST http://localhost:3000/spii/v1/app-b/config \
  -H "Content-Type: application/json" \
  -d '{
    "operation": "ASSIGN",
    "formationAssignmentId": "cross-456",
    "assignedTenant": {"appId": "app-b-id"},
    "receiverTenant": {"appId": "app-a-id"},
    "configuration": "{\"fromPartner\": true}"
  }'

# App A - Cross-tenant (async) - returns 202
curl -X POST http://localhost:3000/spii/v1/app-a/config \
  -H "Content-Type: application/json" \
  -d '{
    "operation": "ASSIGN",
    "formationAssignmentId": "cross-789",
    "assignedTenant": {"appId": "app-a-id"},
    "receiverTenant": {"appId": "app-b-id"},
    "statusReportUrl": "https://compass-gateway.../status"
  }'

# Debug - view pending operations
curl http://localhost:3000/debug/state

# Reset all state
curl -X POST http://localhost:3000/debug/reset
```

## Configuration

| Env Var | Default | Description |
|---------|---------|-------------|
| `PORT` | 3000 | Server port |
| `APP_A_DELAY_SECONDS` | 120 | Delay before App A sends CONFIG_PENDING callback |
| `APP_A_FINAL_DELAY_SECONDS` | 30 | Delay before App A sends final READY callback |
| `UCL_DIRECTOR_URL` | (canary) | UCL Director base URL |
| `MTLS_CERT_PATH` | - | Path to mTLS certificate (required for callbacks) |
| `MTLS_KEY_PATH` | - | Path to mTLS private key (required for callbacks) |

## Deploy to Render.com (Free)

1. Push this folder to a GitHub repo
2. Go to [render.com](https://render.com) → New → Web Service
3. Connect your repo
4. Settings:
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Environment**: Add env vars (see above)
5. Deploy → Get your URL (e.g., `https://spii-mock-xyz.onrender.com`)

**Note**: For async callbacks (App A), you need to provide mTLS certs. You can either:
- Base64 encode certs and decode at runtime
- Mount secrets via Render's secret files feature

## Register Webhooks in UCL

Register different webhook URLs for each app type:

- **App A template/product**: `https://your-app.onrender.com/spii/v1/app-a/config`
- **App B template/product**: `https://your-app.onrender.com/spii/v1/app-b/config`
