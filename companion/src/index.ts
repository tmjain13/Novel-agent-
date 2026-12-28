import { DEFAULT_COMPANION_HOST, DEFAULT_COMPANION_PORT } from './config.ts';
import { startCompanionServer } from './server.ts';

async function main() {
  const port = Number(process.env.NOVEL_COMPANION_PORT || DEFAULT_COMPANION_PORT);
  const allowLocalhostForDev = process.env.NOVEL_COMPANION_ALLOW_LOCALHOST === 'true';
  const headless = process.env.NOVEL_COMPANION_HEADLESS !== 'false';

  const instance = await startCompanionServer({
    host: DEFAULT_COMPANION_HOST,
    port: Number.isFinite(port) ? port : DEFAULT_COMPANION_PORT,
    allowLocalhostForDev,
    headless,
  });

  const { view, oneTimeToken } = instance.createPairingChallenge();

  console.log('\n=== Novel Agent — Optional Local Execution Companion ===');
  console.log(`Listening on:   ${instance.baseUrl} (loopback only)`);
  console.log(`Headless mode:  ${headless}`);
  console.log(`Dev localhost:  ${allowLocalhostForDev}`);
  console.log('\nSingle-use pairing credentials (expires in 2 minutes):');
  console.log(`  Challenge ID: ${view.challengeId}`);
  console.log(`  Pairing Token: ${oneTimeToken}`);
  console.log('\nEnter these in Novel Agent → Connected Services → Advanced: Local Companion Pairing.');
  console.log('Press Ctrl+C to stop cleanly.\n');

  const stop = async (signal: string) => {
    console.log(`\nReceived ${signal}; shutting down companion cleanly...`);
    await instance.shutdown();
    process.exit(0);
  };
  process.once('SIGINT', () => void stop('SIGINT'));
  process.once('SIGTERM', () => void stop('SIGTERM'));
}

main().catch((err) => {
  console.error('Failed to start companion:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
