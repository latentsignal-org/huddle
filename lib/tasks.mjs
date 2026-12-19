/** Flatten Board thread summaries for status and the watcher. */
export function taskList({ tasks }) {
  return tasks.map(({ message }) => ({
    id: message.id,
    channel: message.channel,
    text: message.text,
    state: message.task.state,
    labels: message.labels,
    author: message.author?.handle ?? message.by?.profile ?? "unknown",
  }));
}
