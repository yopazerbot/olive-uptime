// Olive Uptime watchdog.
// A Cloudflare Worker on a Cron Trigger. It has no fetch handler, so it has no public URL.

import { run } from "./watchdog.js";

export default {
  async scheduled(controller, env, ctx) {
    await run(env);
  },
};
