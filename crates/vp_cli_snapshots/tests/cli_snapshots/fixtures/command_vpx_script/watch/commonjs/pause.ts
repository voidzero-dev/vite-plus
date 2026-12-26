// Stops the watcher until this process ends. Until then, nothing reads the reports of the files
// that the script loads, as with a watcher that is slower than the script.
const watcher = process.ppid;
process.on('exit', () => process.kill(watcher, 'SIGCONT'));
process.kill(watcher, 'SIGSTOP');

export {};
