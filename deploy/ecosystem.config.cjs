// PM2 process definition for the FinixMart API (multivendorbackend).
// cwd is the STABLE `current` symlink — never a timestamped release dir —
// so `release.sh` flips and PM2 restarts always resolve the live release,
// including after a rollback.
//
// The backend runs TypeScript directly via tsx (tsconfig has noEmit:true and
// sources import with .ts extensions). `node --import tsx` is the supported
// tsx v4 invocation. Requires Node.js >= 20 on the VPS.
module.exports = {
  apps: [
    {
      name: "finixmart-api",
      cwd: "/srv/finixmart/api/current",
      script: "src/server.ts",
      interpreter: "node",
      node_args: "--import tsx",
      env: {
        NODE_ENV: "production",
      },
      max_memory_restart: "2G",
      kill_timeout: 15000,
      exp_backoff_restart_delay: 200,
    },
  ],
};
