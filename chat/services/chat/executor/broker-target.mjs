import { readFile } from 'node:fs/promises';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { isAbsolute } from 'node:path';

export function selectExecutorBackend(env = process.env) {
  const backend = env.CHAT_EXEC_BACKEND || 'vmm';
  if (backend !== 'vmm' && backend !== 'container') {
    throw new Error('CHAT_EXEC_BACKEND must be vmm or container.');
  }
  return backend;
}

function absolutePath(value, setting) {
  if (!value || !isAbsolute(value) || value.includes('\0')) {
    throw new Error(`${setting} must be an absolute path.`);
  }
  return value;
}

function brokerOrigin(value) {
  const error = new Error('CHAT_EXEC_VMM_URL must be an HTTPS origin.');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw error;
  }
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw error;
  }
  return url;
}

async function vmmTlsOptions(env) {
  const paths = [
    absolutePath(env.CHAT_EXEC_VMM_CA_FILE, 'CHAT_EXEC_VMM_CA_FILE'),
    absolutePath(env.CHAT_EXEC_VMM_CERT_FILE, 'CHAT_EXEC_VMM_CERT_FILE'),
    absolutePath(env.CHAT_EXEC_VMM_KEY_FILE, 'CHAT_EXEC_VMM_KEY_FILE'),
  ];
  try {
    const [ca, cert, key] = await Promise.all(paths.map(path => readFile(path)));
    return { ca, cert, key, rejectUnauthorized: true, minVersion: 'TLSv1.2' };
  } catch (cause) {
    throw new Error('Cannot read the configured VMM broker TLS files.', { cause });
  }
}

const maxReadyBytes = 4096;

function checkReadiness(send, backend) {
  return new Promise((resolve, reject) => {
    const unavailable = cause => reject(new Error(`The ${backend} executor broker is unavailable.`, { cause }));
    const invalid = () => reject(new Error(`The ${backend} executor broker returned invalid readiness data.`));
    const options = {
      method: 'GET',
      path: '/readyz',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
      agent: false,
    };
    try {
      const req = send(options, res => {
        res.once('error', unavailable);
        if (res.statusCode !== 200) {
          res.destroy();
          unavailable();
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxReadyBytes) {
            invalid();
            res.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        res.once('end', () => {
          try {
            const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (reply?.ready === true && reply.protocol === 1 && reply.backend === backend) {
              resolve(backend);
              return;
            }
          } catch {
            // Malformed responses fail the same readiness check.
          }
          invalid();
        });
      });
      req.once('error', unavailable);
      req.end();
    } catch (cause) {
      unavailable(cause);
    }
  });
}

export async function executorBrokerTarget(env = process.env) {
  const backend = selectExecutorBackend(env);
  if (backend === 'container') {
    const socketPath = absolutePath(
      env.CHAT_EXEC_SOCKET || '/run/chat-executor/executor.sock', 'CHAT_EXEC_SOCKET',
    );
    return { backend, socketPath };
  }

  const origin = brokerOrigin(env.CHAT_EXEC_POOL_URL || env.CHAT_EXEC_VMM_URL);
  const tlsOptions = await vmmTlsOptions(env);
  return { backend, origin, tlsOptions };
}

export async function checkExecutorBroker(env = process.env) {
  const target = await executorBrokerTarget(env);
  if (target.backend === 'container') {
    return checkReadiness((options, callback) => requestHttp({ ...options, socketPath: target.socketPath }, callback), target.backend);
  }
  return checkReadiness((options, callback) => requestHttps(target.origin, { ...options, ...target.tlsOptions }, callback), target.backend);
}
