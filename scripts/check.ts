import { main, SetupError } from "./client";

main(process.argv.slice(2)).catch((error: unknown) => {
  // Avoid printing request URLs, credentials or provider response bodies.
  console.error(
    error instanceof SetupError
      ? error.message
      : "Check your network and the local files created by npm run setup.",
  );
  process.exitCode = 1;
});
