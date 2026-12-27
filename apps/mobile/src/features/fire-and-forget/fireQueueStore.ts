import { writeFileAtomically } from "../../lib/atomic-file";
import { parseFireQueueItem, sortFireQueueItems, type FireQueueItem } from "./fireQueueModel";

const FIRE_ROOT_DIRECTORY = "fire-and-forget";
const FIRE_QUEUE_DIRECTORY = "queue";
const FIRE_AUDIO_DIRECTORY = "audio";

async function getQueueDirectory() {
  const { Directory, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, FIRE_ROOT_DIRECTORY, FIRE_QUEUE_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return directory;
}

async function getAudioDirectory() {
  const { Directory, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, FIRE_ROOT_DIRECTORY, FIRE_AUDIO_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return directory;
}

function itemFileName(id: string): string {
  return `${encodeURIComponent(id)}.json`;
}

export async function loadFireQueueItems(): Promise<FireQueueItem[]> {
  const { File } = await import("expo-file-system");
  const directory = await getQueueDirectory();
  const items: FireQueueItem[] = [];
  for (const entry of directory.list()) {
    if (!(entry instanceof File) || !entry.name.endsWith(".json")) continue;
    try {
      const parsed = parseFireQueueItem(JSON.parse(await entry.text()) as unknown);
      if (parsed !== null) items.push(parsed);
    } catch {
      // Leave unreadable entries untouched so a partial write is never lost.
    }
  }
  return sortFireQueueItems(items);
}

export async function saveFireQueueItem(item: FireQueueItem): Promise<void> {
  const { File } = await import("expo-file-system");
  const file = new File(await getQueueDirectory(), itemFileName(item.id));
  await writeFileAtomically(file, JSON.stringify(item));
}

export async function removeFireQueueItem(
  item: Pick<FireQueueItem, "id" | "audioFileName">,
): Promise<void> {
  const { File } = await import("expo-file-system");
  const queueFile = new File(await getQueueDirectory(), itemFileName(item.id));
  if (queueFile.exists) queueFile.delete();
  if (item.audioFileName) {
    const audioFile = new File(await getAudioDirectory(), item.audioFileName);
    if (audioFile.exists) {
      try {
        audioFile.delete();
      } catch {}
    }
  }
}

export async function saveFireRecording(
  item: FireQueueItem,
  sourceUri: string,
): Promise<FireQueueItem> {
  const { File } = await import("expo-file-system");
  const extensionMatch = /\.([a-zA-Z0-9]{1,8})(?:$|\?)/.exec(sourceUri);
  const extension = extensionMatch?.[1]?.toLowerCase() ?? "m4a";
  const fileName = `${encodeURIComponent(item.id)}.${extension}`;
  const destination = new File(await getAudioDirectory(), fileName);
  const source = new File(sourceUri);
  const saved = { ...item, audioFileName: fileName };
  try {
    await source.copy(destination);
    await saveFireQueueItem(saved);
  } catch (error) {
    try {
      if (destination.exists) destination.delete();
    } catch {}
    throw error;
  }
  try {
    source.delete();
  } catch {}
  return saved;
}

export async function getFireAudioUri(audioFileName: string): Promise<string | null> {
  const { File } = await import("expo-file-system");
  const file = new File(await getAudioDirectory(), audioFileName);
  return file.exists ? file.uri : null;
}
