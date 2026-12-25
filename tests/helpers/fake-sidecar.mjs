// Stands in for the Python sidecar. What it does with stop_session is read from <dir>/behaviour for each process.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const dir = process.argv[2];
const log = entry => appendFileSync(`${dir}/log`, `${process.pid} ${entry}\n`);
const spawned = existsSync(`${dir}/log`) ? readFileSync(`${dir}/log`, 'utf8').split('\n').filter(line => line.endsWith(' spawned')).length : 0;
log('spawned');
const plan = JSON.parse(readFileSync(`${dir}/behaviour`, 'utf8'));
const behaviour = plan[Math.min(spawned, plan.length - 1)];
let session = null;
const emit = (type, extra = {}) => process.stdout.write(`${JSON.stringify({ type, mode: 'dictation', sessionId: session, ...extra })}\n`);
const finish = () => {
  emit('dictation_final', { literalTranscript: 'hi', finalText: 'hi', dictionaryText: 'hi', latencyMs: 1 });
  emit('session_stopped_ack');
};

createInterface({ input: process.stdin }).on('line', line => {
  const { command, payload } = JSON.parse(line);
  log(command);
  if (command === 'preload_model') appendFileSync(`${dir}/preloads`, `${JSON.stringify(payload)}\n`);
  if (command === 'start_session') {
    session = payload.sessionId;
    if (behaviour !== 'slow-load') emit('session_state', { state: 'streaming' });
    if (behaviour === 'fatal') setTimeout(() => emit('error', { mode: payload.mode, code: 'apple_stt_pipe', message: 'broken', recoverable: false }), 100);
  }
  if (command !== 'stop_session') return;
  if (behaviour === 'hang') return;
  if (behaviour === 'exit-75') process.exit(75);
  if (behaviour === 'slow-finish') { setTimeout(finish, 900); return; }
  if (behaviour === 'slow-load') setTimeout(() => { emit('session_state', { state: 'streaming' }); emit('capture_stopped'); finish(); }, 900);
  else if (behaviour === 'slow-transcribe') { emit('capture_stopped'); setTimeout(finish, 900); }
  else { emit('capture_stopped'); finish(); }
});
