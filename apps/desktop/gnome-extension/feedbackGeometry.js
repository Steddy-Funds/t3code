// PID comes from the bus daemon, not from the caller. Never focus a different T3 process.
export function findCaptureDestination(windows, pid, title) {
  const owned = windows.filter((window) => window.get_pid() === pid);
  const matching = owned.filter((window) => window.get_title() === title);
  return matching.length === 1 ? matching[0] : undefined;
}
