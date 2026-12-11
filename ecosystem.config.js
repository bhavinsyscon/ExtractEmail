// PM2 settings.  Start: pm2 start ecosystem.config.js   Logs: pm2 logs enquiry-service
// Separate name from the current service, so the two never touch each other.
module.exports = {
  apps: [
    {
      name: "enquiry-service",
      script: "service.js",
      cwd: __dirname,
      instances: 1, // must stay 1: two copies would create every enquiry twice
      autorestart: true,
      restart_delay: 10000, // after a crash wait 10 s before restarting
      max_memory_restart: "500M", // the model runs in Ollama, not here; this process stays small
      kill_timeout: 200000, // on stop/restart give the current email up to 200 s to finish (stopping mid-email can save it twice)
      time: true,
    },
  ],
};
