// Pending edits and moves belong to the file, even when a pane remounts.
// Track it only while operations are outstanding, so a new file at the old
// path gets its own queue immediately after a move.
interface PendingFile {
  path: string;
  tail: Promise<void>;
}

const pending = new Map<string, PendingFile>();
const key = (viewer: string, path: string) => viewer + "\0" + path;

function enqueue<T>(viewer: string, path: string, run: (file: PendingFile) => Promise<T>): Promise<T> {
  const id = key(viewer, path);
  const file = pending.get(id) ?? { path, tail: Promise.resolve() };
  pending.set(id, file);
  const result = file.tail.then(() => run(file));
  // A failed move leaves the path intact. Later saves must still run.
  const tail = result.then(() => {}, () => {});
  file.tail = tail;
  void tail.then(() => {
    const current = key(viewer, file.path);
    if (file.tail === tail && pending.get(current) === file) pending.delete(current);
  });
  return result;
}

export function saveViewerFile(viewer: string, path: string, write: (path: string) => Promise<void>) {
  return enqueue(viewer, path, async (file) => {
    await write(file.path);
    return file.path;
  });
}

export function moveViewerFile(
  viewer: string, path: string, dir: string,
  move: (source: string, dir: string) => Promise<void>,
  didMove: (source: string, destination: string) => void,
) {
  return enqueue(viewer, path, async (file) => {
    const source = file.path;
    const slash = source.lastIndexOf("/");
    if ((source.slice(0, slash) || "/") === dir) return;
    const destination = dir.replace(/\/$/, "") + source.slice(slash);
    await move(source, dir);
    pending.delete(key(viewer, source));
    file.path = destination;
    pending.set(key(viewer, destination), file);
    didMove(source, destination);
  });
}
