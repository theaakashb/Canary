import { app } from "./app.ts";

export default {
  fetch: app.fetch,
  scheduled(): void {
    // Scheduler entry point; monitor checks are added in a later change.
  },
} satisfies ExportedHandler<Env>;
