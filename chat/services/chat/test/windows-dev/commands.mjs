// Synthetic hashes only. The WSL broker (uid 1000) must be able to read the
// declared digest, not the private workspace of the task user (uid 20001).
export const upload = 'set -o pipefail; sha256sum /input/sample.bin | cut -d " " -f 1 > /work/executor-smoke.digest && cp /work/executor-smoke.digest /out/executor-smoke.txt && chmod 0644 /out/executor-smoke.txt';
export const reuse = 'cp /work/executor-smoke.digest /out/executor-reuse.txt && chmod 0644 /out/executor-reuse.txt';
