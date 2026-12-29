import { inspect, trial } from './performance-proposal/trial.mjs';

try {
  const [command, compiler, variant = 'correct', approval] = process.argv.slice(2);
  if (!compiler || !['plan', 'trial'].includes(command) || process.argv.length > 6
    || command === 'plan' && approval !== undefined || command === 'trial' && !approval) {
    throw new Error('usage: local-performance-proposal.mjs plan|trial ABS_COMPILER correct|wrong|cached|interrupted [APPROVAL]');
  }
  const configuration = await inspect(compiler, variant);
  if (command === 'plan') {
    process.stdout.write(JSON.stringify(configuration.plan, null, 2) + '\n');
  } else {
    const report = await trial(configuration, approval);
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    process.exitCode = report.decision.status === 'recommend-review' ? 0 : 1;
  }
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error.message }) + '\n');
  process.exitCode = 2;
}
