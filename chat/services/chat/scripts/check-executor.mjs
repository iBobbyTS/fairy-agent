import { checkExecutorBroker } from '../executor/broker-target.mjs';

try {
  const backend = await checkExecutorBroker();
  console.log(`Executor broker is ready (${backend}).`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
