// Task Scheduler can stop wscript.exe without stopping the hidden Node child.
// Reuse the normal shutdown path when the task host disappears.
const taskHost = process.ppid;
setInterval(() => {
  try {
    process.kill(taskHost, 0);
  } catch (error) {
    if (error.code !== 'ESRCH') return;
    if (!process.emit('SIGTERM', 'SIGTERM')) process.exit(0);
  }
}, 500).unref();
